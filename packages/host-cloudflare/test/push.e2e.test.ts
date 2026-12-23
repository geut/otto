// End to end for push notifications: a real workerd under `wrangler dev` hosts Otto, and a fake push service on
// loopback (`fake-push.ts`) records what Otto POSTs. A Chord client holds `Push` as the phone does: it reads the VAPID
// key, subscribes with keys the test made, and asks for the test push; the test decrypts what the fake got with them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { OttoPrincipal } from "@otto/core/conversation";
import { Push } from "@otto/core/push";
import { decryptPush, type TestSubscriber, testSubscriber, verifyVapid } from "@otto/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { type FakePush, type PushRequest, startFakePush } from "./fake-push.ts";
import { config, freePort, sleep, start, wranglerBin } from "./processes.ts";

describe("Otto keeps push subscriptions and pushes to them", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let pushService: FakePush;
	let host: ReturnType<typeof start> | undefined;

	/** Start workerd under `wrangler dev` with these vars, on the same state. Stops the one running first. */
	const startHost = async (vars: Record<string, string>) => {
		await stopHost();
		const envFile = join(state, "..", `push-${Date.now()}.env`);
		writeFileSync(
			envFile,
			Object.entries(vars)
				.map(([name, value]) => `${name}=${value}\n`)
				.join(""),
		);
		dirs.push(envFile);
		host = start({
			name: "wrangler dev",
			args: [
				wranglerBin,
				"dev",
				"-c",
				config,
				"--ip",
				"127.0.0.1",
				"--port",
				String(port),
				"--inspector-port",
				String(await freePort()),
				"--persist-to",
				state,
				"--env-file",
				envFile,
				"--show-interactive-dev-session=false",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};
	/** Kill workerd at once (SIGKILL): whatever the object was doing stops there. */
	const stopHost = async () => {
		if (host === undefined) return;
		const running = host;
		host = undefined;
		running.kill();
		await new Promise((resolve) =>
			running.child.exitCode !== null ? resolve(null) : running.child.once("exit", resolve),
		);
	};
	// OTTO_OWNER_EMAIL is an Access variable: set alone, Access fails closed. With no email and a local `http:` origin, the
	// JWT has no `sub` (the subject's choice is unit-tested in `push.test.ts`).
	const TEST_VARS = { OTTO_PUSH_ALLOW_LOOPBACK_HTTP: "true" };

	/** Hold `Push` over a Chord link to the object, as the phone does, for the length of `use`. */
	const withPush = async <T>(use: (push: Awaited<ReturnType<typeof hold>>) => Promise<T>): Promise<T> => {
		const client = createHost<OttoPrincipal>({ onError: (error) => console.error("chord client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		const push = await hold(client);
		try {
			return await use(push);
		} finally {
			push.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	};
	const hold = (client: ReturnType<typeof createHost<OttoPrincipal>>) => client.get(Push, {}, BACKGROUND_CONTEXT);

	const until = async <T>(read: () => T, check: (value: T) => boolean, timeoutMs = 30_000): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = read();
			if (check(value)) return value;
			if (Date.now() > deadline) throw new Error(`timed out; last: ${JSON.stringify(value)}`);
			await sleep(50);
		}
	};
	const payloadOf = async (request: PushRequest, subscriber: TestSubscriber) =>
		JSON.parse(new TextDecoder().decode(await decryptPush(request.body, subscriber)));
	const to = (path: string) => pushService.requests.filter((request) => request.path === `/${path}`);

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		dirs.push(state);
		pushService = await startFakePush();
		await startHost(TEST_VARS);
	});

	beforeEach(() => {
		pushService.requests.length = 0;
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		});
	});

	afterAll(async () => {
		for (const child of children) child.kill();
		await pushService?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	let publicKey = "";
	const phone = testSubscriber();

	it("serves a VAPID key, keeps a subscription, and pushes to it encrypted, with TTL and a VAPID header", async () => {
		const subscriber = await phone;
		await withPush(async (push) => {
			publicKey = await until(
				() => push.publicKey.value,
				(key) => key !== "",
			);
			expect(push.subscribed.value).toBe(false);
			await push.subscribe({ endpoint: pushService.endpoint("phone"), keys: subscriber.keys }, BACKGROUND_CONTEXT);
			// The same endpoint again keeps one subscription.
			await push.subscribe({ endpoint: pushService.endpoint("phone"), keys: subscriber.keys }, BACKGROUND_CONTEXT);
			await until(
				() => push.subscribed.value,
				(subscribed) => subscribed,
			);
			await push.test(BACKGROUND_CONTEXT);
		});
		const [sent] = await until(
			() => to("phone"),
			(requests) => requests.length === 1,
		);
		if (sent === undefined) throw new Error("no push");
		expect(sent.method).toBe("POST");
		expect(sent.headers["content-encoding"]).toBe("aes128gcm");
		expect(sent.headers.ttl).toBe("86400");
		const claims = await verifyVapid(String(sent.headers.authorization), publicKey);
		expect(claims.aud).toBe(pushService.url);
		expect(claims.sub).toBeUndefined();
		expect(claims.exp * 1000 - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
		expect(await payloadOf(sent, subscriber)).toEqual({
			title: "Otto",
			body: expect.stringContaining("Notifications are on"),
			url: "/",
			tag: "otto-test",
		});
		await sleep(500);
		// One subscription: one push.
		expect(pushService.requests).toHaveLength(1);
	});

	it("keeps the key and the subscription after workerd is killed and started again", async () => {
		const subscriber = await phone;
		await startHost(TEST_VARS);
		await withPush(async (push) => {
			expect(
				await until(
					() => push.publicKey.value,
					(key) => key !== "",
				),
			).toBe(publicKey);
			expect(push.subscribed.value).toBe(true);
			await push.test(BACKGROUND_CONTEXT);
		});
		const [sent] = await until(
			() => to("phone"),
			(requests) => requests.length === 1,
		);
		if (sent === undefined) throw new Error("no push");
		expect((await payloadOf(sent, subscriber)).tag).toBe("otto-test");
	});

	it("drops a subscription whose endpoint answers 410, and tries a 503 again", async () => {
		const gone = await testSubscriber();
		const busy = await testSubscriber();
		pushService.set("gone", { status: 410 });
		// Busy once, with a Retry-After of 1 s: the next try is a pi-durable sleep, woken by the object's alarm.
		pushService.set("busy", [{ status: 503, headers: { "retry-after": "1" } }, { status: 201 }]);
		await withPush(async (push) => {
			await push.subscribe({ endpoint: pushService.endpoint("gone"), keys: gone.keys }, BACKGROUND_CONTEXT);
			await push.subscribe({ endpoint: pushService.endpoint("busy"), keys: busy.keys }, BACKGROUND_CONTEXT);
			await push.test(BACKGROUND_CONTEXT);
		});
		await until(
			() => to("busy").length,
			(n) => n === 2,
		);
		expect(to("gone")).toHaveLength(1);
		const [first, second] = to("busy");
		if (first === undefined || second === undefined) throw new Error("no retry");
		expect((await payloadOf(second, busy)).tag).toBe("otto-test");
		pushService.requests.length = 0;
		await withPush((push) => push.test(BACKGROUND_CONTEXT));
		await until(
			() => to("busy").length + to("phone").length,
			(n) => n === 2,
		);
		await sleep(500);
		// The 410 dropped it: no push goes there again.
		expect(to("gone")).toHaveLength(0);
	});

	it("refuses a loopback http: endpoint without the test-only setting", async () => {
		const subscriber = await testSubscriber();
		await startHost({});
		await withPush(async (push) => {
			await expect(
				push.subscribe({ endpoint: pushService.endpoint("refused"), keys: subscriber.keys }, BACKGROUND_CONTEXT),
			).rejects.toMatchObject({ code: "refused_endpoint" });
		});
	});

	it("delivers a push asked for just before workerd is killed, once the object runs again", async () => {
		const subscriber = await testSubscriber();
		await startHost(TEST_VARS);
		await withPush(async (push) => {
			await push.subscribe({ endpoint: pushService.endpoint("evicted"), keys: subscriber.keys }, BACKGROUND_CONTEXT);
		});
		// The first try never gets an answer: workerd is killed with the push sent but not settled.
		pushService.set("evicted", [{ status: 0, hang: true }, { status: 201 }]);
		await withPush((push) => push.test(BACKGROUND_CONTEXT));
		await until(
			() => to("evicted").length,
			(n) => n === 1,
		);
		await stopHost();
		// Started again: the object opens on its next request (or its alarm), resumes the send task, and the push goes out.
		await startHost(TEST_VARS);
		const fetched = await fetch(`http://127.0.0.1:${port}/debug`);
		expect(fetched.ok).toBe(true);
		const requests = await until(
			() => to("evicted"),
			(requests) => requests.length === 2,
			90_000,
		);
		const delivered = requests[1];
		if (delivered === undefined) throw new Error("not delivered");
		expect((await payloadOf(delivered, subscriber)).tag).toBe("otto-test");
	});
});
