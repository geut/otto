// A new Needs you pushes one notification to the owner's phones: the decision as its body, its tag naming the Needs
// you, and its URL opening the app at it. Raised again (a tool rerun after a crash, or another caller with the same ID),
// it pushes nothing more. Without a subscription, raising works as before.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OttoPrincipal } from "../src/conversation.ts";
import { needsYouExtension, needsYouPush, raiseNeedsYou } from "../src/needs-you.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import {
	jsonBytes,
	keepVapidKeys,
	MAX_PAYLOAD_BYTES,
	type PushPort,
	pushExtension,
	pushPayload,
	subscribe,
} from "../src/push.ts";
import { Push } from "../src/push-contract.ts";
import {
	decryptPush,
	ECHO_MODEL,
	echoModels,
	type ScriptedToolCall,
	type TestSubscriber,
	testSubscriber,
} from "../src/testing.ts";
import { generateVapidKeys } from "../src/webpush.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** "unsure <topic>" makes the model ask the owner about <topic>, with two options. */
const ASK: ScriptedToolCall = {
	line: /^unsure/,
	tool: "ask_owner",
	args: (line) => {
		const topic = line.slice("unsure ".length);
		return {
			decision: `What to do about ${topic}?`,
			options: [`Merge ${topic}`, `Wait on ${topic}`],
			reasoning: `I lean to waiting on ${topic}.`,
		};
	},
};

type Sent = { url: string; headers: Headers; body: Uint8Array };

/** A push service on a fake `fetch`, answering 201: records each request. */
function fakePushService() {
	const sent: Sent[] = [];
	const fetch: PushPort["fetch"] = async (url, init) => {
		sent.push({ url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) });
		return new Response(null, { status: 201 });
	};
	return { sent, fetch };
}

const port = (fetch: PushPort["fetch"]): PushPort => ({
	fetch,
	subject: () => "mailto:owner@example.com",
	allowLoopbackHttp: false,
});

const ENDPOINT = "https://push.example.net/send/phone";

/** Otto with the push port on `fetch` and, unless `subscribed` is false, the phone's subscription kept. */
async function openOtto(
	fetch: PushPort["fetch"],
	subscriber: TestSubscriber,
	subscribed = true,
	storage: Storage = new MemoryStorage(),
) {
	const otto = await Otto.open({
		storage,
		models: echoModels({ toolCalls: [ASK] }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		push: port(fetch),
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: () => {} });
	cleanup.push(() => server.close(context));
	const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: () => {} });
	await client.load([], context);
	cleanup.push(() => client.close(context));
	const [near, far] = memoryLinkPair();
	server.accept(far, { principal: { kind: "owner" } }, context);
	client.connect(near, { principal: { kind: "otto" } }, context);
	const push = await client.get(Push, {}, context);
	cleanup.push(async () => push.release());
	if (subscribed) await push.subscribe({ endpoint: ENDPOINT, keys: subscriber.keys }, context);
	return otto;
}

const payloadOf = async (sent: Sent, subscriber: TestSubscriber) =>
	JSON.parse(new TextDecoder().decode(await decryptPush(sent.body, subscriber)));

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("a new Needs you's notification", () => {
	it("is pushed once, with the decision as its body, a tag naming the Needs you, and a URL that opens it", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const otto = await openOtto(service.fetch, subscriber);
		const outcome = await otto.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		expect(outcome.kind).toBe("answer");
		const [item] = await otto.needsYou();
		const id = item?.id ?? "";
		expect(id).toMatch(/^[0-9a-f]{8}$/);
		await vi.waitFor(() => expect(service.sent).toHaveLength(1));
		const [sent] = service.sent as [Sent];
		expect(sent.url).toBe(ENDPOINT);
		expect(sent.headers.get("urgency")).toBe("high");
		expect(await payloadOf(sent, subscriber)).toEqual({
			title: "Otto needs you",
			body: "What to do about PR 7?",
			url: `/?needs-you=${id}`,
			tag: `needs-you:${id}`,
		});
		// Answering it, and the run it resumes, push nothing more.
		await otto.answer(id, "1");
		await settle();
		expect(service.sent).toHaveLength(1);
	});

	it("is titled with the name the owner gave Otto, as of when it is raised", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const otto = await openOtto(service.fetch, subscriber);
		await otto.say({ sayId: toSayId("s1"), text: "/character name Ada" });
		await otto.say({ sayId: toSayId("s2"), text: "unsure PR 7" });
		await vi.waitFor(() => expect(service.sent).toHaveLength(1));
		expect(await payloadOf(service.sent[0] as Sent, subscriber)).toMatchObject({ title: "Ada needs you" });
	});

	it("is pushed once per Needs you: two Needs you, two notifications, each with its own tag", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const otto = await openOtto(service.fetch, subscriber);
		await otto.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		await otto.say({ sayId: toSayId("s2"), text: "unsure PR 8" });
		const ids = (await otto.needsYou()).map((item) => item.id);
		await vi.waitFor(() => expect(service.sent).toHaveLength(2));
		const tags = await Promise.all(service.sent.map(async (sent) => (await payloadOf(sent, subscriber)).tag));
		expect(tags.sort()).toEqual(ids.map((id) => `needs-you:${id}`).sort());
	});

	it("works as before without any subscription: the Needs you is raised, and nothing is sent", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const otto = await openOtto(service.fetch, subscriber, false);
		const outcome = await otto.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		expect(outcome.kind === "answer" ? outcome.text : "").toMatch(/^ask_owner answered: Asked the owner: Needs you /);
		expect(await otto.needsYou()).toHaveLength(1);
		await settle();
		expect(service.sent).toEqual([]);
		expect(otto.wake()).toEqual({ active: false });
	});

	it("cuts a long decision to fit the payload, keeping the URL and tag whole", () => {
		const message = needsYouPush({ id: "1a2b3c4d", decision: "Which way? ".repeat(500) }, "Otto");
		expect(message).toMatchObject({ url: "/?needs-you=1a2b3c4d", tag: "needs-you:1a2b3c4d", urgency: "high" });
		const payload = pushPayload(message);
		expect(jsonBytes(payload)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
		expect(payload.body).toMatch(/^Which way\? .*…$/);
		expect(payload).toMatchObject({ title: "Otto needs you", url: message.url, tag: message.tag });
	});
});

describe("raising a Needs you again", () => {
	it("enqueues no second push for one already raised, as on a rerun after a crash or from another caller", async () => {
		const subscriber = await testSubscriber();
		const service = fakePushService();
		const registry = createRegistry();
		registry.install(needsYouExtension);
		registry.install(pushExtension(port(service.fetch)));
		const harness = await Harness.open(new MemoryStorage(), { models: echoModels(), registry }, context);
		cleanup.push(() => harness.close(context));
		const root = await harness.root(context, { agent: { model: ECHO_MODEL } });
		const vapid = await generateVapidKeys();
		await root.commit(async (tx) => {
			await keepVapidKeys(tx, vapid);
			await subscribe(tx, { endpoint: ENDPOINT, keys: subscriber.keys }, { allowLoopbackHttp: false, now: 0 });
		}, context);
		const ask = {
			id: "1a2b3c4d",
			decision: "Merge PR 7?",
			options: ["Merge", "Wait"],
			reasoning: "Green.",
			askedAt: 0,
		};
		await root.commit((tx) => raiseNeedsYou(tx, root, ask), context);
		await root.commit((tx) => raiseNeedsYou(tx, root, ask), context);
		await root.commit((tx) => raiseNeedsYou(tx, root, { ...ask, decision: "Merge PR 7 now?" }), context);
		harness.resume();
		await vi.waitFor(() => expect(service.sent).toHaveLength(1));
		// Nothing else queued: no send task left to run or sleeping until a retry.
		await vi.waitFor(() => expect(harness.wake()).toEqual({ active: false }));
		await settle();
		expect(service.sent).toHaveLength(1);
		expect(await payloadOf(service.sent[0] as Sent, subscriber)).toMatchObject({
			body: "Merge PR 7?",
			tag: "needs-you:1a2b3c4d",
		});
	});

	it("keeps the one enqueued push across a restart: an ambiguous send is retried with the same tag, not dropped", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-needs-push-")), "otto.sqlite");
		const subscriber = await testSubscriber();
		// The push service takes the first push (the phone shows it, and the owner may dismiss it), and the process stops
		// before its answer is recorded.
		const taken: Sent[] = [];
		const first = await openOtto(
			async (url, init) => {
				taken.push({ url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) });
				// No answer until the process stops (which aborts the request).
				return new Promise<Response>((_resolve, reject) =>
					init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
				);
			},
			subscriber,
			true,
			(await openNodeSqliteStorage(file)) as Storage,
		);
		await first.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		const id = (await first.needsYou())[0]?.id ?? "";
		await vi.waitFor(() => expect(taken).toHaveLength(1));
		await first.close();

		const service = fakePushService();
		const second = await openOtto(service.fetch, subscriber, false, (await openNodeSqliteStorage(file)) as Storage);
		await vi.waitFor(() => expect(service.sent).toHaveLength(1));
		await vi.waitFor(() => expect(second.wake().active).toBe(false));
		await settle();
		// Sent once more, and only once; the same notification (tag), so a phone still showing the first one replaces it.
		expect(service.sent).toHaveLength(1);
		const [replayed, original] = await Promise.all([
			payloadOf(service.sent[0] as Sent, subscriber),
			payloadOf(taken[0] as Sent, subscriber),
		]);
		expect(replayed).toEqual(original);
		expect(replayed.tag).toBe(`needs-you:${id}`);
		// Still one Needs you.
		expect((await second.needsYou()).map((item) => item.id)).toEqual([id]);
	});
});
