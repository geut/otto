import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Journal } from "../src/journal.ts";
import { Link } from "../src/link.ts";
import { LinkNotRunning, linkStatus, type SayEvent, sayThroughLink, serveLocal } from "../src/local.ts";
import { fakeSockets } from "./fake-socket.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const run of cleanup.splice(0)) run();
});

async function serve() {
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
	const server: Server = await serveLocal(link, socketPath);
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
		fake.last.receive({ type: "welcome", protocol: 1 });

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
