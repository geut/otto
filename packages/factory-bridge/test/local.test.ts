import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventState } from "../src/event-state.ts";
import { Factory } from "../src/factory.ts";
import { EventFollower } from "../src/follower.ts";
import { Journal } from "../src/journal.ts";
import { Link } from "../src/link.ts";
import {
	LinkNotRunning,
	type LocalOptions,
	linkStatus,
	type SayEvent,
	sayThroughLink,
	serveLocal,
} from "../src/local.ts";
import { Reconciler } from "../src/reconcile.ts";
import { Redactor } from "../src/redact.ts";
import { setTicket, startFakeFactory } from "./fake-factory.ts";
import { fakeSockets } from "./fake-socket.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const run of cleanup.splice(0)) run();
});

async function serve(options: LocalOptions = {}) {
	const home = mkdtempSync(join(tmpdir(), "otto-local-"));
	const fake = fakeSockets();
	const link = new Link({
		url: "ws://otto.test/bridge",
		journal: new Journal(join(home, "journal.json")),
		socket: fake.factory,
	});
	link.start();
	// The Otto home need not exist yet: the first `otto link` makes it.
	const socketPath = join(home, "home", "link.sock");
	const server: Server = await serveLocal(link, socketPath, options);
	cleanup.push(() => {
		link.stop();
		server.close();
	});
	return { link, fake, socketPath };
}

describe("otto say through the running link", () => {
	it("says a line and gets Otto's answer", async () => {
		const { fake, socketPath } = await serve();
		fake.last.open();
		fake.last.receive({ type: "welcome", protocol: 7 });

		const events: SayEvent[] = [];
		const outcome = sayThroughLink({ socketPath, text: "hello", onEvent: (event) => events.push(event) });
		await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
		const say = fake.last.messages()[1];
		if (say?.type !== "say") throw new Error(`expected a say, got ${JSON.stringify(say)}`);
		expect(say.text).toBe("hello");
		fake.last.receive({ type: "answer", sayId: say.sayId, text: "hi there" });

		await expect(outcome).resolves.toEqual({ kind: "answer", text: "hi there" });
		expect(events[0]).toMatchObject({ type: "said", status: "online" });
	});

	it("tells the caller when Otto can't be reached", async () => {
		const { link, socketPath } = await serve();
		const events: SayEvent[] = [];
		void sayThroughLink({ socketPath, text: "hello", onEvent: (event) => events.push(event) }).catch(() => {});
		await vi.waitFor(() => expect(events).toHaveLength(1));
		expect(events[0]).toMatchObject({ type: "said", status: "connecting" });
		expect(link.pending).toBe(1);
		expect(await linkStatus(socketPath)).toEqual({ status: "connecting", url: "ws://otto.test/bridge", pending: 1 });
	});

	it("refuses a second link on the same socket", async () => {
		const { link, socketPath } = await serve();
		await expect(serveLocal(link, socketPath)).rejects.toThrow(/already running/);
	});

	it("refuses a socket path too long for Unix", async () => {
		const { link } = await serve();
		await expect(serveLocal(link, `/tmp/${"x".repeat(100)}/link.sock`)).rejects.toThrow(/Set OTTO_HOME/);
	});

	it("says so when no link is running", async () => {
		const socketPath = join(mkdtempSync(join(tmpdir(), "otto-local-")), "link.sock");
		await expect(sayThroughLink({ socketPath, text: "hello", onEvent: () => {} })).rejects.toBeInstanceOf(
			LinkNotRunning,
		);
	});
});

describe("otto status with a factory", () => {
	async function withFactory(token: string | undefined) {
		const fake = await startFakeFactory();
		cleanup.push(() => void fake.stop());
		const redactor = new Redactor();
		redactor.add(fake.token);
		const factory = new Factory({ url: new URL(fake.url), token });
		const { socketPath } = await serve({ factory, redact: redactor.redact });
		return { fake, socketPath };
	}

	it("shows the factory URL and the client the bridge reads as", async () => {
		const { fake, socketPath } = await withFactory("fct_otto-test-token-0123456789abcdef");
		expect((await linkStatus(socketPath)).factory).toEqual({ url: fake.url, client: { name: "otto", scope: "act" } });
		expect(fake.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /v1/me"]);
	});

	it("never shows the token, even when the factory's answer holds it", async () => {
		const { fake, socketPath } = await withFactory("fct_otto-test-token-0123456789abcdef");
		fake.set("/v1/me", { body: { name: `otto ${fake.token}`, onBehalfOf: null, scope: "read" } });
		const report = await linkStatus(socketPath);
		expect(report.factory?.client?.name).toBe("otto [redacted]");
		expect(JSON.stringify(report)).not.toContain(fake.token);
	});

	it("says when no token is configured", async () => {
		const { fake, socketPath } = await withFactory(undefined);
		expect((await linkStatus(socketPath)).factory).toEqual({
			url: fake.url,
			client: null,
			problem: "no factory token configured",
		});
		expect(fake.requests).toEqual([]);
	});
});

describe("otto status with the factory's events", () => {
	it("shows whether the bridge follows the events, its last revision and how many judgment events wait", async () => {
		const fake = await startFakeFactory();
		cleanup.push(() => void fake.stop());
		const home = mkdtempSync(join(tmpdir(), "otto-local-"));
		const factory = new Factory({ url: new URL(fake.url), token: fake.token });
		const events = new EventFollower({ factory, state: new EventState(join(home, "events.json")) });
		const { socketPath } = await serve({ factory, events });
		expect((await linkStatus(socketPath)).events).toEqual({ status: "stopped", revision: null, waiting: 0 });
		events.start();
		cleanup.push(() => void events.stop());
		await vi.waitFor(() => expect(fake.streams).toBe(1));
		setTicket(fake, "geut-otto-8-3e8e6d10", { status: "failed" });
		fake.emit("stop", "geut-otto-8-3e8e6d10");
		fake.emit("card", null);
		await vi.waitFor(async () =>
			expect((await linkStatus(socketPath)).events).toEqual({ status: "following", revision: 2, waiting: 1 }),
		);
	});

	it("shows when a Factory view last went to Otto, and why the last try sent none", async () => {
		const fake = await startFakeFactory();
		cleanup.push(() => void fake.stop());
		const home = mkdtempSync(join(tmpdir(), "otto-local-"));
		const factory = new Factory({ url: new URL(fake.url), token: fake.token });
		const events = new EventFollower({ factory, state: new EventState(join(home, "events.json")) });
		const reconciler = new Reconciler({
			read: () => factory.view(() => events.revision),
			online: () => true,
			send: () => true,
			retryMs: 1,
		});
		cleanup.push(() => reconciler.stop());
		const { socketPath } = await serve({ factory, events, reconciler });
		const view = async () => (await linkStatus(socketPath)).events?.view;
		expect(await view()).toEqual({ sentAt: null, triedAt: null, problem: null });
		reconciler.welcomed();
		await vi.waitFor(async () => expect((await view())?.sentAt).not.toBeNull());
		const sentAt = (await view())?.sentAt;
		fake.set("/v1/agents", { destroy: true });
		reconciler.welcomed();
		await vi.waitFor(async () =>
			expect(await view()).toEqual({
				sentAt,
				triedAt: expect.any(Number),
				problem: "the factory can't be reached",
			}),
		);
	});

	it("says when the events aren't followed for want of a token", async () => {
		const fake = await startFakeFactory();
		cleanup.push(() => void fake.stop());
		const home = mkdtempSync(join(tmpdir(), "otto-local-"));
		const factory = new Factory({ url: new URL(fake.url), token: undefined });
		const events = new EventFollower({ factory, state: new EventState(join(home, "events.json")) });
		events.start();
		const { socketPath } = await serve({ factory, events });
		expect((await linkStatus(socketPath)).events).toEqual({ status: "no_token", revision: null, waiting: 0 });
	});
});
