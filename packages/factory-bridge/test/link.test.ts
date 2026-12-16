import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toSayId } from "@otto/core/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Journal } from "../src/journal.ts";
import { Link, type LinkStatus } from "../src/link.ts";
import { fakeSockets } from "./fake-socket.ts";

const journalFile = () => join(mkdtempSync(join(tmpdir(), "otto-link-")), "journal.json");

let link: Link | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	link?.stop();
	link = undefined;
	vi.useRealTimers();
});

function start(options: { journal?: Journal; headers?: Record<string, string> } = {}) {
	const fake = fakeSockets();
	const statuses: LinkStatus[] = [];
	const journal = options.journal ?? new Journal(journalFile());
	link = new Link({
		url: "ws://otto.test/bridge",
		journal,
		socket: fake.factory,
		onStatus: (status) => statuses.push(status),
		...(options.headers ? { headers: options.headers } : {}),
	});
	link.start();
	return { link, fake, statuses, journal };
}

const welcome = { type: "welcome", protocol: 1 };

describe("Link", () => {
	it("says hello on connect, and is online once welcomed", () => {
		const { fake, statuses } = start({ headers: { "CF-Access-Client-Id": "id" } });
		expect(fake.last.headers).toEqual({ "CF-Access-Client-Id": "id" });
		fake.last.open();
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 1 }]);
		expect(statuses).toEqual(["connecting"]);
		fake.last.receive(welcome);
		expect(statuses).toEqual(["connecting", "online"]);
	});

	it("sends a say and settles it with Otto's answer", async () => {
		const { link, fake, journal } = start();
		fake.last.open();
		fake.last.receive(welcome);
		const { sayId, outcome } = link.say("hello");
		expect(fake.last.messages().at(-1)).toEqual({ type: "say", sayId, text: "hello" });
		expect(journal.has(sayId)).toBe(true);
		fake.last.receive({ type: "answer", sayId, text: "hi" });
		await expect(outcome).resolves.toEqual({ kind: "answer", text: "hi" });
		expect(journal.has(sayId)).toBe(false);
	});

	it("keeps a say through a drop and sends it again on reconnect", async () => {
		const { link, fake, statuses } = start();
		fake.last.open();
		fake.last.receive(welcome);
		const { sayId, outcome } = link.say("hello");
		fake.last.drop();
		expect(statuses.at(-1)).toBe("offline");

		await vi.advanceTimersByTimeAsync(1_000);
		expect(fake.sockets).toHaveLength(2);
		fake.last.open();
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 1 }]);
		fake.last.receive(welcome);
		expect(fake.last.messages().at(-1)).toEqual({ type: "say", sayId, text: "hello" });

		fake.last.receive({ type: "unanswered", sayId, reason: "model_error", detail: "no key" });
		await expect(outcome).resolves.toEqual({ kind: "unanswered", reason: "model_error", detail: "no key" });
	});

	it("presents its headers on every connection: after a drop, a failed attempt, and a dead link", async () => {
		const headers = { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": "secret" };
		const { fake } = start({ headers });
		fake.last.open();
		fake.last.receive(welcome);
		// Otto drops the link.
		fake.last.drop();
		await vi.advanceTimersByTimeAsync(1_000);
		// The attempt fails before it opens (as a 401 from Access does).
		fake.last.drop(1006);
		await vi.advanceTimersByTimeAsync(2_000);
		fake.last.open();
		fake.last.receive(welcome);
		// No pong: the link drops it and dials again.
		fake.last.answersClose = false;
		await vi.advanceTimersByTimeAsync(30_000 + 10_000 + 3_000 + 1_000);
		expect(fake.sockets.length).toBeGreaterThanOrEqual(4);
		for (const socket of fake.sockets) expect(socket.headers).toEqual(headers);
	});

	it("never logs a header value from a connection error", () => {
		const lines: string[] = [];
		link = new Link({
			url: "ws://otto.test/bridge",
			journal: new Journal(journalFile()),
			headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": "the-secret" },
			log: (line) => lines.push(line),
			socket: (_url, headers) => {
				throw new TypeError(`invalid header value: ${headers["CF-Access-Client-Secret"]}`);
			},
		});
		link.start();
		expect(lines).toEqual(["can't connect to ws://otto.test/bridge: invalid header value: [redacted]"]);
	});

	it("never logs a header value a peer echoes back, nor shows one in its URL", async () => {
		const lines: string[] = [];
		const fake = fakeSockets();
		link = new Link({
			url: "wss://bridge:the-secret@otto.test/bridge?k=the-secret",
			journal: new Journal(journalFile()),
			headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": "the-secret" },
			log: (line) => lines.push(line),
			socket: fake.factory,
		});
		link.start();
		expect(link.url).toBe("wss://otto.test/bridge");
		fake.last.open();
		fake.last.receive("you sent the-secret");
		fake.last.receive({ type: "refused", reason: "bad token the-secret" });
		fake.last.receive(welcome);
		fake.last.onclose?.({ code: 4000, reason: "echo the-secret" });
		expect(lines.length).toBeGreaterThanOrEqual(3);
		for (const line of lines) expect(line).not.toContain("the-secret");
		expect(lines.join("\n")).toContain("echo [redacted]");
	});

	it("redacts a peer's stray message before cutting it short, so no part of a secret straddling the cut shows", () => {
		const secret = "straddling-secret-0123456789";
		const lines: string[] = [];
		const fake = fakeSockets();
		link = new Link({
			url: "wss://otto.test/bridge",
			journal: new Journal(journalFile()),
			headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": secret },
			log: (line) => lines.push(line),
			socket: fake.factory,
		});
		link.start();
		fake.last.open();
		// The secret starts at each offset around the 120-character cut, and in a message far longer than it.
		for (let start = 100; start <= 121; start++) fake.last.receive(`${"x".repeat(start)}${secret} trailing`);
		fake.last.receive(`${"y".repeat(5_000)}${secret}`);
		expect(lines).toHaveLength(23);
		for (const line of lines) {
			for (let length = 4; length <= secret.length; length++) expect(line).not.toContain(secret.slice(0, length));
		}
		expect(lines[0]).toBe(`ignored a message that isn't Otto's: ${"x".repeat(100)}[redacted] trailing`);
	});

	it("sends says left by an earlier bridge process", () => {
		const journal = new Journal(journalFile());
		journal.add({ sayId: toSayId("old"), text: "from before", at: 1 });
		const { fake } = start({ journal });
		fake.last.open();
		fake.last.receive(welcome);
		expect(fake.last.messages().at(-1)).toEqual({ type: "say", sayId: "old", text: "from before" });
	});

	it("waits for the welcome before sending a say", () => {
		const { link, fake } = start();
		fake.last.open();
		const { sayId } = link.say("early");
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 1 }]);
		fake.last.receive(welcome);
		expect(fake.last.messages().at(-1)).toEqual({ type: "say", sayId, text: "early" });
	});

	it("backs off between failed attempts, and starts over once welcomed", async () => {
		const { fake } = start();
		for (const wait of [500, 1_000, 2_000, 4_000]) {
			const before = fake.sockets.length;
			fake.last.drop();
			await vi.advanceTimersByTimeAsync(wait / 2 - 1);
			expect(fake.sockets).toHaveLength(before);
			await vi.advanceTimersByTimeAsync(wait / 2 + 1);
			expect(fake.sockets).toHaveLength(before + 1);
		}
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.drop();
		await vi.advanceTimersByTimeAsync(500);
		expect(fake.sockets).toHaveLength(6);
	});

	it("reconnects when its close goes unanswered", async () => {
		const { fake } = start();
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.answersClose = false;

		// Pings get no pong: the link is dead though no close came.
		await vi.advanceTimersByTimeAsync(30_000 + 10_000);
		expect(fake.last.closedWith).toBe(4001);
		expect(fake.sockets).toHaveLength(1);

		// The close is never answered (spikes/parked-tool): give up on it and dial again.
		await vi.advanceTimersByTimeAsync(3_000 + 1_000);
		expect(fake.sockets).toHaveLength(2);
	});

	it("stays up while Otto's runtime answers pings", async () => {
		const { fake } = start();
		fake.last.open();
		fake.last.receive(welcome);
		for (let i = 0; i < 5; i++) {
			await vi.advanceTimersByTimeAsync(30_000);
			expect(fake.last.sent.at(-1)).toBe("ping");
			fake.last.receive("pong");
		}
		await vi.advanceTimersByTimeAsync(15_000);
		expect(fake.sockets).toHaveLength(1);
		expect(fake.last.closedWith).toBeUndefined();
	});

	it("ignores a stale socket after it moved on", async () => {
		const { link, fake } = start();
		const first = fake.last;
		first.open();
		first.receive(welcome);
		first.drop();
		await vi.advanceTimersByTimeAsync(1_000);
		const { sayId, outcome } = link.say("hi");
		first.receive({ type: "answer", sayId, text: "from a dead socket" });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "answer", sayId, text: "from the live one" });
		await expect(outcome).resolves.toEqual({ kind: "answer", text: "from the live one" });
	});
});
