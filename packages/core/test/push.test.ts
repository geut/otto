import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Storage, type Wake } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OttoPrincipal } from "../src/conversation.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import {
	jsonBytes,
	MAX_PAYLOAD_BYTES,
	MAX_PUSH_ATTEMPTS,
	PUSH_RETRY_DELAYS_MS,
	type PushMessage,
	type PushPort,
	pushPayload,
} from "../src/push.ts";
import { Push } from "../src/push-contract.ts";
import {
	decryptPush,
	ECHO_MODEL,
	echoModels,
	type TestSubscriber,
	testSubscriber,
	verifyVapid,
} from "../src/testing.ts";
import { toBase64Url } from "../src/webpush.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

type Sent = { url: string; headers: Headers; body: Uint8Array };

/** A push service on a fake `fetch`: records each request and answers with what `answer` says (201 by default). */
function fakePushService(
	answer: (sent: Sent, n: number) => Response | Promise<Response> = () => new Response(null, { status: 201 }),
) {
	const sent: Sent[] = [];
	const fetch: PushPort["fetch"] = async (url, init) => {
		const request = { url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) };
		sent.push(request);
		return answer(request, sent.length);
	};
	return { sent, fetch };
}

async function openOtto(
	options: Partial<OttoOptions> & { fetch?: PushPort["fetch"]; noPort?: boolean; principal?: OttoPrincipal } = {},
) {
	const errors: unknown[] = [];
	const { fetch, noPort, principal, ...rest } = options;
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		...(noPort
			? {}
			: {
					push: {
						fetch: fetch ?? fakePushService().fetch,
						subject: () => "mailto:owner@example.com",
						allowLoopbackHttp: false,
					},
				}),
		...rest,
	});
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await otto.close();
	};
	cleanup.push(close);
	const server = await otto.serveConversation({ onError: (error) => errors.push(error) });
	cleanup.push(() => server.close(context));
	const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: (error) => errors.push(error) });
	await client.load([], context);
	cleanup.push(() => client.close(context));
	const [near, far] = memoryLinkPair();
	server.accept(far, { principal: principal ?? { kind: "owner" } }, context);
	client.connect(near, { principal: { kind: "otto" } }, context);
	const push = await client.get(Push, {}, context);
	cleanup.push(async () => push.release());
	return { otto, push, close, errors };
}

const subscription = (subscriber: TestSubscriber, endpoint = "https://push.example.net/send/abc") => ({
	endpoint,
	keys: subscriber.keys,
});

const MESSAGE: PushMessage = {
	title: "Needs you",
	body: 'Merge geut/otto#16? "Yes" or "Wait"',
	url: "/?needs-you=1a2b3c4d",
	tag: "needs-you-1a2b3c4d",
	urgency: "high",
};

const until = async <T>(read: () => T, check: (value: T) => boolean, timeout = 5_000) =>
	vi.waitFor(
		() => {
			const value = read();
			if (!check(value)) throw new Error(`not yet: ${JSON.stringify(value)}`);
			return value;
		},
		{ timeout, interval: 10 },
	);

const tempFile = () => join(mkdtempSync(join(tmpdir(), "otto-push-")), "otto.sqlite");

describe("the Push contract", () => {
	it("serves a VAPID public key that stays the same after a restart", async () => {
		const file = tempFile();
		const first = await openOtto({ storage: (await openNodeSqliteStorage(file)) as Storage });
		const key = first.push.publicKey.value;
		expect(key).toMatch(/^[A-Za-z0-9_-]{87}$/);
		expect(await first.otto.vapidPublicKey()).toBe(key);
		await first.close();
		const second = await openOtto({ storage: (await openNodeSqliteStorage(file)) as Storage });
		expect(second.push.publicKey.value).toBe(key);
	});

	it("keeps a subscription across a restart, and one per endpoint when the same endpoint subscribes again", async () => {
		const file = tempFile();
		const subscriber = await testSubscriber();
		const first = await openOtto({ storage: (await openNodeSqliteStorage(file)) as Storage });
		expect(first.push.subscribed.value).toBe(false);
		await first.push.subscribe(subscription(subscriber), context);
		await until(
			() => first.push.subscribed.value,
			(v) => v,
		);
		await first.close();

		const service = fakePushService();
		const { otto, push } = await openOtto({
			storage: (await openNodeSqliteStorage(file)) as Storage,
			fetch: service.fetch,
		});
		expect(push.subscribed.value).toBe(true);
		// The same endpoint again, with new keys: still one subscription, and the new keys are used.
		const renewed = await testSubscriber();
		await push.subscribe(subscription(renewed), context);
		expect(await otto.push(MESSAGE)).toBe(1);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		const sent = service.sent[0] as Sent;
		expect(JSON.parse(new TextDecoder().decode(await decryptPush(sent.body, renewed))).title).toBe(MESSAGE.title);
	});

	it("refuses an endpoint that isn't https:, and keys that aren't a subscription's", async () => {
		const subscriber = await testSubscriber();
		const { push } = await openOtto();
		for (const endpoint of ["http://127.0.0.1:9/push", "http://push.example.net/x", "file:///etc/passwd", "nope"]) {
			await expect(push.subscribe(subscription(subscriber, endpoint), context)).rejects.toMatchObject({
				code: "refused_endpoint",
			});
		}
		await expect(
			push.subscribe({ endpoint: "https://push.example.net/x", keys: { p256dh: "AAAA", auth: "BBBB" } }, context),
		).rejects.toMatchObject({ code: "refused_keys" });
		expect(push.subscribed.value).toBe(false);
	});

	it("refuses a correctly shaped public key that isn't a P-256 point, and keeps the subscription it would replace", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(subscriber), context);
		// 65 bytes starting 0x04, but not on the curve.
		const point = new Uint8Array(65).fill(1);
		point[0] = 4;
		const offCurve = { p256dh: toBase64Url(point), auth: subscriber.keys.auth };
		await expect(
			push.subscribe({ endpoint: subscription(subscriber).endpoint, keys: offCurve }, context),
		).rejects.toMatchObject({ code: "refused_keys" });
		await expect(otto.subscribe({ endpoint: "https://push.example.net/new", keys: offCurve })).rejects.toMatchObject({
			code: "refused_keys",
		});
		// The kept subscription still has its own keys: the push reaches it, and it decrypts.
		expect(await otto.push(MESSAGE)).toBe(1);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		const sent = service.sent[0] as Sent;
		expect(sent.url).toBe(subscription(subscriber).endpoint);
		expect(JSON.parse(new TextDecoder().decode(await decryptPush(sent.body, subscriber))).title).toBe(MESSAGE.title);
	});

	it("accepts a loopback http: endpoint only when the port allows it (tests)", async () => {
		const subscriber = await testSubscriber();
		const { push } = await openOtto({
			push: { fetch: fakePushService().fetch, subject: () => undefined, allowLoopbackHttp: true },
		});
		await push.subscribe(subscription(subscriber, "http://127.0.0.1:9/push/1"), context);
		await until(
			() => push.subscribed.value,
			(v) => v,
		);
		await expect(push.subscribe(subscription(subscriber, "http://example.com/push/1"), context)).rejects.toMatchObject({
			code: "refused_endpoint",
		});
	});

	it("refuses subscribe and test to the bridge's token: only the owner's login decides where pushes go", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const { otto, push } = await openOtto({ fetch: service.fetch, principal: { kind: "bridge" } });
		// It reads the key, as any holder does.
		expect(push.publicKey.value).toMatch(/^[A-Za-z0-9_-]{87}$/);
		await expect(
			push.subscribe(subscription(subscriber, "https://attacker.example.net/x"), context),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(push.test(context)).rejects.toMatchObject({ code: "forbidden" });
		await expect(push.keeps({ endpoint: "https://attacker.example.net/x" }, context)).rejects.toMatchObject({
			code: "forbidden",
		});
		expect(push.subscribed.value).toBe(false);
		expect(await otto.push(MESSAGE)).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(service.sent).toHaveLength(0);
	});

	it("sends a confirmation push with `test`", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const { push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(subscriber), context);
		await push.test(context);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		const payload = JSON.parse(new TextDecoder().decode(await decryptPush((service.sent[0] as Sent).body, subscriber)));
		expect(payload).toMatchObject({ title: "Otto", url: "/", tag: "otto-test" });
	});

	it("titles the confirmation push with the name the owner gave Otto", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await otto.say({ sayId: toSayId("s1"), text: "/character name Ada" });
		await push.subscribe(subscription(subscriber), context);
		await push.test(context);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		const payload = JSON.parse(new TextDecoder().decode(await decryptPush((service.sent[0] as Sent).body, subscriber)));
		expect(payload).toMatchObject({ title: "Ada", tag: "otto-test" });
	});
});

describe("pushing to the owner", () => {
	it("POSTs to every kept subscription, encrypted, with a TTL and a VAPID header that verifies", async () => {
		const phone = await testSubscriber();
		const laptop = await testSubscriber();
		const service = fakePushService();
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(phone, "https://web.push.apple.com/phone"), context);
		await push.subscribe(subscription(laptop, "https://fcm.googleapis.com/fcm/send/laptop"), context);
		expect(await otto.push(MESSAGE)).toBe(2);
		await until(
			() => service.sent.length,
			(n) => n === 2,
		);
		for (const [subscriber, origin] of [
			[phone, "https://web.push.apple.com"],
			[laptop, "https://fcm.googleapis.com"],
		] as const) {
			const sent = service.sent.find((s) => s.url.startsWith(origin)) as Sent;
			expect(sent.headers.get("content-encoding")).toBe("aes128gcm");
			expect(sent.headers.get("ttl")).toBe("86400");
			expect(sent.headers.get("urgency")).toBe("high");
			expect(sent.headers.get("topic")).toBe("needs-you-1a2b3c4d");
			const claims = await verifyVapid(sent.headers.get("authorization") ?? "", push.publicKey.value);
			expect(claims.aud).toBe(origin);
			expect(claims.sub).toBe("mailto:owner@example.com");
			const payload = JSON.parse(new TextDecoder().decode(await decryptPush(sent.body, subscriber)));
			expect(payload).toEqual({ title: MESSAGE.title, body: MESSAGE.body, url: MESSAGE.url, tag: MESSAGE.tag });
		}
	});

	it("delivers multibyte and JSON-escaped text at the byte bound, cutting the body and keeping the URL and tag", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(subscriber), context);
		const url = `/?needs-you=1a2b3c4d&from=${"ü".repeat(200)}`;
		const messages: PushMessage[] = [
			// 1,000 four-byte emoji: within the character bound, 4,000 bytes.
			{ title: "🦦".repeat(120), body: "🦦".repeat(1_000), url, tag: "needs-you-1a2b3c4d" },
			// Characters JSON escapes: quotes, backslashes and control characters take 2 to 6 bytes each.
			{ title: '"\\'.repeat(40), body: '"\\\u0001'.repeat(250), url, tag: 'tag "with" \\ quotes' },
		];
		for (const message of messages) {
			const payload = pushPayload(message);
			expect(jsonBytes(payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
			// As close to the bound as one more character allows: nothing is cut that would have fit.
			expect(jsonBytes(payload)).toBeGreaterThan(MAX_PAYLOAD_BYTES - 8);
			expect(payload.url).toBe(url);
			expect(payload.tag).toBe(message.tag);
			expect(message.body.startsWith(payload.body.slice(0, -1))).toBe(true);
		}
		for (const message of messages) await otto.push(message);
		await until(
			() => service.sent.length,
			(n) => n === messages.length,
		);
		for (const [i, message] of messages.entries()) {
			const sent = service.sent[i] as Sent;
			const payload = JSON.parse(new TextDecoder().decode(await decryptPush(sent.body, subscriber)));
			expect(payload).toEqual(pushPayload(message));
		}
		// A payload that fits is kept whole.
		expect(pushPayload(MESSAGE)).toEqual({
			title: MESSAGE.title,
			body: MESSAGE.body,
			url: MESSAGE.url,
			tag: MESSAGE.tag,
		});
	});

	it("does nothing with no subscription kept, or with no push port", async () => {
		const service = fakePushService();
		const { otto } = await openOtto({ fetch: service.fetch });
		expect(await otto.push(MESSAGE)).toBe(0);
		expect(otto.wake().active).toBe(false);

		const subscriber = await testSubscriber();
		const bare = await openOtto({ noPort: true });
		// Without a port a loopback http: endpoint is refused too; an https: one is kept, and a push does nothing.
		await bare.push.subscribe(subscription(subscriber), context);
		expect(await bare.otto.push(MESSAGE)).toBe(1);
		await until(
			() => bare.otto.wake().active,
			(active) => !active,
		);
		expect(service.sent).toHaveLength(0);
	});

	it("drops a subscription whose endpoint answers 404 or 410, and keeps the others", async () => {
		const gone = await testSubscriber();
		const missing = await testSubscriber();
		const kept = await testSubscriber();
		const service = fakePushService(
			({ url }) => new Response(null, { status: url.endsWith("/gone") ? 410 : url.endsWith("/missing") ? 404 : 201 }),
		);
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(gone, "https://push.example.net/gone"), context);
		await push.subscribe(subscription(missing, "https://push.example.net/missing"), context);
		await push.subscribe(subscription(kept, "https://push.example.net/kept"), context);
		const withAll = await until(
			() => push.membership.value,
			(value) => value.startsWith("3:"),
		);
		await otto.push(MESSAGE);
		await until(
			() => service.sent.length,
			(n) => n === 3,
		);
		await until(
			() => otto.wake().active,
			(active) => !active,
		);
		service.sent.length = 0;
		await otto.push(MESSAGE);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		expect(service.sent[0]?.url).toBe("https://push.example.net/kept");
		expect(push.subscribed.value).toBe(true);
		// The membership digest changed with the drops, though `subscribed` didn't.
		expect(push.membership.value).not.toBe(withAll);
		// Each browser asks after its own: the dropped ones are no longer kept, the other one is.
		expect(await push.keeps({ endpoint: "https://push.example.net/gone" }, context)).toBe(false);
		expect(await push.keeps({ endpoint: "https://push.example.net/missing" }, context)).toBe(false);
		expect(await push.keeps({ endpoint: "https://push.example.net/kept" }, context)).toBe(true);
	});

	it("tries a 5xx again after a durable sleep: no timer, the host's wake-up is armed for it", async () => {
		const subscriber = await testSubscriber();
		const wakes: Wake[] = [];
		const service = fakePushService(() => new Response(null, { status: 503 }));
		const { otto, push } = await openOtto({ fetch: service.fetch, wakeHost: async (wake) => void wakes.push(wake) });
		await push.subscribe(subscription(subscriber), context);
		const at = Date.now();
		await otto.push(MESSAGE);
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		// Asleep until the next try, 30 s on: nothing runs meanwhile, and the host is told when to wake.
		const wake = await until(
			() => otto.wake(),
			(w) => !w.active && w.at !== undefined,
		);
		expect(wake.at).toBeGreaterThanOrEqual(at + PUSH_RETRY_DELAYS_MS[0]);
		expect(wake.at).toBeLessThan(at + PUSH_RETRY_DELAYS_MS[0] + 5_000);
		expect(wakes.at(-1)).toEqual(wake);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(service.sent).toHaveLength(1);
	});

	it("tries a 429 or 5xx again when it is due, and gives up after a bounded number of tries", async () => {
		const subscriber = await testSubscriber();
		// Retry-After: 0, so each try is due at once.
		const service = fakePushService(
			(_sent, n) => new Response(null, { status: n % 2 === 0 ? 429 : 503, headers: { "retry-after": "0" } }),
		);
		const { otto, push } = await openOtto({ fetch: service.fetch });
		await push.subscribe(subscription(subscriber), context);
		await otto.push(MESSAGE);
		await until(
			() => service.sent.length,
			(n) => n === MAX_PUSH_ATTEMPTS,
		);
		await until(
			() => otto.wake(),
			(wake) => !wake.active && wake.at === undefined,
		);
		await otto.resume();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(service.sent).toHaveLength(MAX_PUSH_ATTEMPTS);
		// Still kept: a busy push service says nothing about the subscription.
		expect(push.subscribed.value).toBe(true);
	});

	it("delivers a push asked for just before the process stops, once it runs again", async () => {
		const file = tempFile();
		const subscriber = await testSubscriber();
		// The push service never answers in the first process: it stops with the push not sent.
		const hung = fakePushService(() => new Promise<Response>(() => {}));
		const first = await openOtto({ storage: (await openNodeSqliteStorage(file)) as Storage, fetch: hung.fetch });
		await first.push.subscribe(subscription(subscriber), context);
		await first.otto.push(MESSAGE);
		await first.close();

		const service = fakePushService();
		const second = await openOtto({ storage: (await openNodeSqliteStorage(file)) as Storage, fetch: service.fetch });
		await until(
			() => service.sent.length,
			(n) => n === 1,
		);
		const payload = JSON.parse(new TextDecoder().decode(await decryptPush((service.sent[0] as Sent).body, subscriber)));
		expect(payload.title).toBe(MESSAGE.title);
		await until(
			() => second.otto.wake().active,
			(active) => !active,
		);
		expect(service.sent).toHaveLength(1);
	});
});
