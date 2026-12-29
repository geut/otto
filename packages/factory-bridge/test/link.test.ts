import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReadResult, toSayId } from "@otto/core/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Factory } from "../src/factory.ts";
import { Journal } from "../src/journal.ts";
import { Link, type LinkStatus, type Reader } from "../src/link.ts";
import { Redactor } from "../src/redact.ts";
import { startFakeFactory } from "./fake-factory.ts";
import { fakeSockets } from "./fake-socket.ts";

const journalFile = () => join(mkdtempSync(join(tmpdir(), "otto-link-")), "journal.json");

let link: Link | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	link?.stop();
	link = undefined;
	vi.useRealTimers();
});

function start(
	options: {
		journal?: Journal;
		headers?: Record<string, string>;
		url?: string;
		read?: Reader;
		redact?: (text: string) => string;
		holdsSecret?: (url: string) => boolean;
		log?: (line: string) => void;
	} = {},
) {
	const fake = fakeSockets();
	const statuses: LinkStatus[] = [];
	const journal = options.journal ?? new Journal(journalFile());
	link = new Link({
		url: options.url ?? "ws://otto.test/bridge",
		journal,
		socket: fake.factory,
		onStatus: (status) => statuses.push(status),
		...(options.headers ? { headers: options.headers } : {}),
		...(options.read ? { read: options.read } : {}),
		...(options.redact ? { redact: options.redact } : {}),
		...(options.holdsSecret ? { holdsSecret: options.holdsSecret } : {}),
		...(options.log ? { log: options.log } : {}),
	});
	link.start();
	return { link, fake, statuses, journal };
}

const welcome = { type: "welcome", protocol: 7 };

describe("Link", () => {
	it("says hello on connect, and is online once welcomed", () => {
		const { fake, statuses } = start({ headers: { "CF-Access-Client-Id": "id" } });
		expect(fake.last.headers).toEqual({ "CF-Access-Client-Id": "id" });
		fake.last.open();
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 7 }]);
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
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 7 }]);
		fake.last.receive(welcome);
		expect(fake.last.messages().at(-1)).toEqual({ type: "say", sayId, text: "hello" });

		fake.last.receive({ type: "unanswered", sayId, reason: "model_error", detail: "no key" });
		await expect(outcome).resolves.toEqual({ kind: "unanswered", reason: "model_error", detail: "no key" });
	});

	describe("judgment events", () => {
		const event = (revision: number) => ({
			revision,
			ticket: "geut-otto-8-3e8e6d10",
			kind: "question" as const,
			identity: "0".repeat(64),
			data: {
				ticket: {
					key: "geut-otto-8-3e8e6d10",
					title: "Judgment events",
					stage: "work",
					status: "waiting_for_user",
					statusReason: `asked with ${TOKEN}`,
					needsUser: true,
					progress: { done: 0, total: 3, current: null },
					updatedAt: "2026-12-18T10:00:00.000Z",
				},
				attention: [],
				runs: [],
				moreRuns: false,
				newerRuns: false,
			},
			readAt: 1_766_052_000_000,
		});
		const TOKEN = "fct_otto-test-token-0123456789abcdef";
		/** A queue as the event state keeps it: events with their identity, until delivered. */
		const queue = (revisions: number[]) => {
			const waiting = revisions.map((revision) => ({ ...event(revision), kept: "on the bridge" }));
			return {
				add: (revision: number) => void waiting.push({ ...event(revision), kept: "on the bridge" }),
				pending: () => [...waiting],
				delivered: (revision: number) => {
					const at = waiting.findIndex((judgment) => judgment.revision === revision);
					if (at >= 0) waiting.splice(at, 1);
				},
			};
		};
		const redactToken = (text: string) => text.replaceAll(TOKEN, "[redacted]");

		it("sends one at once while online, every waiting one after each welcome, and forgets one Otto acknowledged", async () => {
			const judgments = queue([1]);
			const fake = fakeSockets();
			link = new Link({
				url: "ws://otto.test/bridge",
				journal: new Journal(journalFile()),
				socket: fake.factory,
				judgments,
				redact: redactToken,
			});
			link.start();
			fake.last.open();
			fake.last.receive(welcome);
			const sent = (socket = fake.last) => socket.messages().filter((message) => message?.type === "judgment");
			expect(sent()).toEqual([{ type: "judgment", ...event(1), data: expect.anything() }]);
			// Only the event's fields cross: whatever else the queue keeps stays on the bridge, and the token is scrubbed.
			expect(fake.last.sent.join("\n")).not.toContain("on the bridge");
			expect(fake.last.sent.join("\n")).not.toContain(TOKEN);
			expect(fake.last.sent.join("\n")).toContain("asked with [redacted]");

			// Recorded while online: sent at once.
			// The follower keeps it first, then tells the link.
			judgments.add(2);
			link.judgment(event(2));
			expect(sent().map((message) => message?.type === "judgment" && message.revision)).toEqual([1, 2]);

			// Dropped before an acknowledgment: both go again after the next welcome.
			fake.last.drop();
			await vi.advanceTimersByTimeAsync(1_000);
			fake.last.open();
			fake.last.receive(welcome);
			expect(sent().map((message) => message?.type === "judgment" && message.revision)).toEqual([1, 2]);
		});

		it("forgets a judgment event once Otto acknowledges it, and sends it no more", async () => {
			const judgments = queue([1, 2]);
			const fake = fakeSockets();
			link = new Link({
				url: "ws://otto.test/bridge",
				journal: new Journal(journalFile()),
				socket: fake.factory,
				judgments,
			});
			link.start();
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "judged", revision: 1 });
			expect(judgments.pending().map(({ revision }) => revision)).toEqual([2]);
			fake.last.drop();
			await vi.advanceTimersByTimeAsync(1_000);
			fake.last.open();
			fake.last.receive(welcome);
			const resent = fake.last.messages().filter((message) => message?.type === "judgment");
			expect(resent.map((message) => message?.type === "judgment" && message.revision)).toEqual([2]);
		});

		it("holds one recorded while offline until the next welcome", () => {
			const judgments = queue([]);
			const fake = fakeSockets();
			link = new Link({
				url: "ws://otto.test/bridge",
				journal: new Journal(journalFile()),
				socket: fake.factory,
				judgments,
			});
			link.start();
			fake.last.open();
			link.judgment(event(3));
			expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 7 }]);
		});

		it("sends a Factory view only while Otto is linked, with every string redacted", () => {
			const fake = fakeSockets();
			link = new Link({
				url: "ws://otto.test/bridge",
				journal: new Journal(journalFile()),
				socket: fake.factory,
				redact: (text) => text.replaceAll("fct_secret", "[redacted]"),
			});
			const data = {
				readAt: 1,
				tickets: [
					{
						key: "geut-otto-7-ab6b5d15",
						title: "Leaked fct_secret",
						stage: "work",
						status: "active",
						statusReason: null,
						needsUser: false,
						progress: { done: 0, total: 1, current: null },
						updatedAt: "t",
						issue: "https://github.com/geut/otto/issues/7",
						waiting: "unknown" as const,
					},
				],
				agents: [],
			};
			link.start();
			fake.last.open();
			expect(link.view(data)).toBe(false);
			fake.last.receive(welcome);
			expect(link.view(data)).toBe(true);
			const updates = fake.last.messages().filter((message) => message?.type === "view");
			expect(updates).toHaveLength(1);
			expect(JSON.stringify(updates)).toContain("Leaked [redacted]");
			expect(JSON.stringify(updates)).not.toContain("fct_secret");
		});

		it("keeps going when an acknowledgment can't be written", () => {
			const lines: string[] = [];
			const fake = fakeSockets();
			link = new Link({
				url: "ws://otto.test/bridge",
				journal: new Journal(journalFile()),
				socket: fake.factory,
				log: (line) => lines.push(line),
				judgments: {
					pending: () => [],
					delivered: () => {
						throw new Error("The bridge's event state (OTTO_HOME/events.json) can't be written: EACCES");
					},
				},
			});
			link.start();
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "judged", revision: 1 });
			expect(lines).toContain("The bridge's event state (OTTO_HOME/events.json) can't be written: EACCES");
			expect(link.status).toBe("online");
		});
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
		fake.last.receive(welcome);
		fake.last.receive("you sent the-secret");
		fake.last.receive({ type: "refused", reason: "bad token the-secret" });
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
		expect(lines[0]).toBe(`ignored a message that isn't Otto's (${100 + secret.length + 9} characters)`);
	});

	it("logs a rejected frame without its payload, so a token hidden in JSON escapes never shows", () => {
		const lines: string[] = [];
		const redactor = new Redactor();
		const token = "fct_escaped-token-0123456789";
		redactor.add(token);
		const { fake } = start({ redact: redactor.redact, log: (line) => lines.push(line) });
		fake.last.open();
		const escaped = [...token].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
		// Valid JSON that fails Otto's schema, its token spelled in \u escapes.
		fake.last.receive(`{"type":"welcome","protocol":"${escaped}"}`);
		expect(lines).toEqual([expect.stringMatching(/^ignored a message that isn't Otto's \(\d+ characters\)$/)]);
		expect(JSON.parse(`"${escaped}"`)).toBe(token);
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
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 7 }]);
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

	it("refuses an Otto that speaks another protocol, and stays offline", async () => {
		const lines: string[] = [];
		const { fake, statuses } = start({ log: (line) => lines.push(line) });
		fake.last.open();
		fake.last.receive({ type: "welcome", protocol: 3 });
		expect(statuses).not.toContain("online");
		expect(fake.last.closedWith).toBe(4001);
		expect(lines.join("\n")).toMatch(/Otto speaks protocol 3; this bridge speaks 7/);
	});

	it("drops and redials when a protocol-3 Otto refuses its hello, as a real one does", async () => {
		const lines: string[] = [];
		const { link, fake, statuses } = start({ log: (line) => lines.push(line) });
		const first = fake.last;
		first.open();
		// What a protocol-3 Otto answers a v3 hello with, its pings still answered.
		first.receive({ type: "refused", reason: "protocol 4; Otto speaks 3" });
		first.receive("pong");
		expect(first.closedWith).toBe(4001);
		expect(lines.join("\n")).toContain("dropping the link: Otto refused the handshake");
		// A welcome on the dropped socket changes nothing.
		first.receive(welcome);
		expect(statuses).not.toContain("online");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(statuses).toContain("offline");
		expect(fake.sockets.length).toBeGreaterThan(1);
		// A say waits in the journal meanwhile; reads aren't served.
		expect(link.status).not.toBe("online");
	});

	it("only logs a refusal after Otto's welcome", () => {
		const lines: string[] = [];
		const { fake, statuses } = start({ log: (line) => lines.push(line) });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "refused", reason: "not a bridge message" });
		expect(fake.last.closedWith).toBeUndefined();
		expect(statuses.at(-1)).toBe("online");
		expect(lines).toEqual(["Otto refused a message: not a bridge message"]);
	});
});

describe("Link factory reach", () => {
	it("tells Otto whether it reaches the factory after each welcome, first, and on each change while linked", async () => {
		const { link, fake } = start();
		fake.last.open();
		fake.last.receive(welcome);
		// Nothing known yet: the factory can't be reached, as far as the bridge knows.
		expect(fake.last.reaches()).toEqual([false]);
		expect(JSON.parse(fake.last.sent[1] ?? "")).toEqual({ type: "factory_reach", reachable: false });
		link.factoryReach(true);
		link.factoryReach(true);
		link.factoryReach(false);
		link.factoryReach(true);
		expect(fake.last.reaches()).toEqual([false, true, false, true]);

		// A change while offline goes after the next welcome, as the bridge knows it then.
		fake.last.drop();
		link.factoryReach(false);
		await vi.advanceTimersByTimeAsync(1_000);
		fake.last.open();
		expect(fake.last.reaches()).toEqual([]);
		fake.last.receive(welcome);
		expect(fake.last.reaches()).toEqual([false]);
	});

	it("sends nothing of the factory before Otto's welcome", () => {
		const { link, fake } = start();
		fake.last.open();
		link.factoryReach(true);
		expect(fake.last.reaches()).toEqual([]);
		fake.last.receive(welcome);
		expect(fake.last.reaches()).toEqual([true]);
	});

	it("follows the factory through its reads: reachable while it answers, not once it stops", async () => {
		vi.useRealTimers();
		const factory = await startFakeFactory();
		const reaches: boolean[] = [];
		try {
			const proxy = new Factory({
				url: new URL(factory.url),
				token: factory.token,
				timeoutMs: 500,
				onReach: (reachable) => reaches.push(reachable),
			});
			expect(proxy.reachable).toBeUndefined();
			expect((await proxy.read("status", undefined)).ok).toBe(true);
			// An error answer is still the factory answering.
			factory.set("/v1/agents", { status: 500, body: { type: "internal", status: 500 } });
			expect((await proxy.read("status", undefined)).ok).toBe(false);
			expect(reaches).toEqual([true]);
			await factory.stop();
			const down = await proxy.read("status", undefined);
			expect(down).toMatchObject({ ok: false, failure: { kind: "factory_unreachable" } });
			expect(reaches).toEqual([true, false]);
			expect(proxy.reachable).toBe(false);
		} finally {
			await factory.stop();
		}
	});
});

describe("Link reads", () => {
	const SECRET = "fct_link-secret-token-0123456789";
	const redactor = () => {
		const redactor = new Redactor();
		redactor.add(SECRET);
		return redactor.redact;
	};

	it("answers Otto's read with the reader's result", async () => {
		const calls: Array<[string, unknown]> = [];
		const read: Reader = async (name, params) => {
			calls.push([name, params]);
			return { ok: true, data: { tickets: [], more: false, agents: [] } };
		};
		const { fake } = start({ read });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "read", requestId: "r1", read: "status", params: {} });
		await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
		expect(calls).toEqual([["status", {}]]);
		expect(fake.last.messages().at(-1)).toEqual({
			type: "read_result",
			requestId: "r1",
			result: { ok: true, data: { tickets: [], more: false, agents: [] } },
		});
	});

	it("ignores a read before Otto's welcome, and never reads for it", async () => {
		const calls: string[] = [];
		const read: Reader = async (name) => {
			calls.push(name);
			return { ok: true, data: {} };
		};
		const { fake } = start({ read });
		fake.last.open();
		fake.last.receive({ type: "read", requestId: "r1", read: "status" });
		fake.last.receive({ type: "welcome", protocol: 3 });
		fake.last.receive({ type: "read", requestId: "r2", read: "status" });
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toEqual([]);
		expect(fake.last.messages()).toEqual([{ type: "hello", protocol: 7 }]);
	});

	it("drops a read's result when the connection that asked is gone", async () => {
		let finish!: (result: ReadResult) => void;
		const read: Reader = () => new Promise((resolve) => (finish = resolve));
		const { fake } = start({ read });
		const first = fake.last;
		first.open();
		first.receive(welcome);
		first.receive({ type: "read", requestId: "r1", read: "status" });
		first.drop();
		await vi.advanceTimersByTimeAsync(1_000);
		const second = fake.last;
		expect(second).not.toBe(first);
		second.open();
		finish({ ok: true, data: { tickets: [] } });
		await vi.advanceTimersByTimeAsync(0);
		second.receive(welcome);
		await vi.advanceTimersByTimeAsync(0);
		expect([...first.sent, ...second.sent].join("\n")).not.toContain("read_result");
	});

	it("refuses reads when it has no reader", async () => {
		const { fake } = start();
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "read", requestId: "r1", read: "status" });
		await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
		expect(fake.last.messages().at(-1)).toMatchObject({
			type: "read_result",
			requestId: "r1",
			result: { ok: false, failure: { kind: "refused" } },
		});
	});

	it("scrubs the token from everything it sends and logs", async () => {
		const lines: string[] = [];
		const read: Reader = async () => ({ ok: true, data: { echoed: `Bearer ${SECRET}` } });
		const { fake } = start({ read, redact: redactor(), log: (line) => lines.push(line) });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "read", requestId: "r1", read: "status" });
		fake.last.receive({ type: "refused", reason: `not otto's: ${SECRET}` });
		await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
		expect(fake.last.messages().at(-1)).toEqual({
			type: "read_result",
			requestId: "r1",
			result: { ok: true, data: { echoed: "Bearer [redacted]" } },
		});
		expect(fake.last.sent.join("\n")).not.toContain(SECRET);
		expect(lines.join("\n")).toContain("[redacted]");
		expect(lines.join("\n")).not.toContain(SECRET);
	});

	it("sends the factory's status through the allowlist, as valid JSON with no token in it", async () => {
		vi.useRealTimers();
		const factory = await startFakeFactory();
		try {
			const redactor = new Redactor();
			redactor.add(factory.token);
			const proxy = new Factory({ url: new URL(factory.url), token: factory.token });
			const escaped = `%66${factory.token.slice(1).replaceAll("-", "%2D")}`;
			factory.set("/v1/agents", {
				body: {
					items: [
						{
							activity: "Reading /home/owner/x.ts",
							model: "m",
							paneName: "work-01",
							runId: "run-1",
							sessionFile: "/home/owner/.factory/sessions/x.jsonl",
							stage: "work",
							startedAt: null,
							task: `see "https://evil.test/?t=${escaped}" then`,
							ticket: "geut-otto-7-ab6b5d15",
						},
					],
				},
			});
			const { fake } = start({ read: (name, params) => proxy.read(name, params), redact: redactor.redact });
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "read", requestId: "r1", read: "status" });
			// The hello, the factory reach after the welcome, then the reply.
			await vi.waitFor(() => expect(fake.last.sent).toHaveLength(3));
			const frame = fake.last.sent[2] ?? "";
			expect(JSON.parse(frame)).toMatchObject({
				type: "read_result",
				requestId: "r1",
				result: {
					ok: true,
					data: {
						agents: [{ runId: "run-1", task: 'see "[redacted]" then' }],
						tickets: [{ displayRef: "geut/otto#7" }],
					},
				},
			});
			expect(frame).not.toMatch(/sessionFile|paneName|activity|\/home\//);
			expect(decodeURIComponent(frame).toLowerCase()).not.toContain(factory.token.toLowerCase());
		} finally {
			await factory.stop();
		}
	});

	it.each([
		["an empty read name", { read: "" }],
		["an overlong read name", { read: "s".repeat(500) }],
		["a name off the allowlist", { read: "tickets" }],
		["array parameters on status", { read: "status", params: ["x"] }],
		["a string for parameters", { read: "status", params: "x" }],
		["parameters on status", { read: "status", params: { key: "../../v1/me" } }],
	])("answers a read with %s with refused, and the factory gets no request", async (_what, read) => {
		vi.useRealTimers();
		const factory = await startFakeFactory();
		try {
			const proxy = new Factory({ url: new URL(factory.url), token: factory.token });
			const { fake } = start({ read: (name, params) => proxy.read(name, params) });
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "read", requestId: "r1", ...read });
			await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
			expect(fake.last.messages().at(-1)).toMatchObject({
				type: "read_result",
				requestId: "r1",
				result: { ok: false, failure: { kind: "refused" } },
			});
			expect(factory.requests).toEqual([]);
		} finally {
			await factory.stop();
		}
	});

	it("leaves out a displayRef that redaction would change, so every ref sent is owner/repo#n", async () => {
		vi.useRealTimers();
		const token = "fct_repo-name-token-0123456789";
		const factory = await startFakeFactory({ token });
		try {
			const redactor = new Redactor();
			redactor.add(token);
			const proxy = new Factory({ url: new URL(factory.url), token, redact: redactor.redact });
			const page = (await (
				await fetch(`${factory.url}/v1/tickets?status=open`, { headers: { authorization: `Bearer ${token}` } })
			).json()) as { items: Array<Record<string, unknown>> };
			const ticket = page.items[0];
			factory.set("/v1/tickets?status=open", {
				body: {
					items: [
						{ ...ticket, displayRef: `geut/${token}#7` },
						{ ...ticket, displayRef: "geut/otto#7" },
					],
					nextCursor: null,
				},
			});
			const { fake } = start({ read: (name, params) => proxy.read(name, params), redact: redactor.redact });
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "read", requestId: "r1", read: "status" });
			// The hello, the factory reach after the welcome, then the reply.
			await vi.waitFor(() => expect(fake.last.sent).toHaveLength(3));
			const reply = JSON.parse(fake.last.sent[2] ?? "") as {
				result: { data: { tickets: Array<{ displayRef?: string }> } };
			};
			expect(reply.result.data.tickets.map((t) => t.displayRef)).toEqual([undefined, "geut/otto#7"]);
			for (const { displayRef } of reply.result.data.tickets) {
				if (displayRef !== undefined) expect(displayRef).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[0-9]+$/);
			}
			expect(fake.last.sent[2]).not.toContain(token);
		} finally {
			await factory.stop();
		}
	});

	it("scrubs the Access secret and the factory token together, from frames and log lines", async () => {
		const lines: string[] = [];
		const access = "access+secret/0123";
		const read: Reader = async () => ({ ok: true, data: { a: `x ${access} y`, b: `x ${SECRET} y` } });
		const { fake } = start({
			read,
			headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": access },
			redact: redactor(),
			log: (line) => lines.push(line),
		});
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ type: "refused", reason: `bad ${access} and ${SECRET}` });
		fake.last.receive({ type: "read", requestId: "r1", read: "status" });
		await vi.waitFor(() => expect(fake.last.messages()).toHaveLength(2));
		expect(fake.last.messages().at(-1)).toMatchObject({
			result: { data: { a: "x [redacted] y", b: "x [redacted] y" } },
		});
		const shown = [...fake.last.sent, ...lines].join("\n");
		expect(shown).not.toContain(access);
		expect(shown).not.toContain(SECRET);
		expect(lines.join("\n")).toContain("bad [redacted] and [redacted]");
	});

	it("never dials with an Access header that holds the factory token", () => {
		const lines: string[] = [];
		const { fake, statuses } = start({
			headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": SECRET },
			redact: redactor(),
			log: (line) => lines.push(line),
		});
		expect(fake.sockets).toHaveLength(0);
		expect(statuses.at(-1)).toBe("stopped");
		expect(lines.join("\n")).toMatch(/Access service token contains the factory token/);
		expect(lines.join("\n")).not.toContain(SECRET);
	});

	it("leaves out a displayRef its own redaction would change: an Access client ID as the repo", async () => {
		vi.useRealTimers();
		const factory = await startFakeFactory();
		try {
			const page = (await (
				await fetch(`${factory.url}/v1/tickets?status=open`, { headers: { authorization: `Bearer ${factory.token}` } })
			).json()) as { items: Array<Record<string, unknown>> };
			factory.set("/v1/tickets?status=open", {
				body: {
					items: [
						{ ...page.items[0], displayRef: "geut/bridge.access#7" },
						{ ...page.items[0], displayRef: "geut/otto#7" },
					],
					nextCursor: null,
				},
			});
			const proxy: { factory?: Factory } = {};
			const { link, fake } = start({
				headers: { "CF-Access-Client-Id": "bridge.access", "CF-Access-Client-Secret": "access-secret-0123" },
				read: (name, params) => (proxy.factory as Factory).read(name, params),
			});
			proxy.factory = new Factory({ url: new URL(factory.url), token: factory.token, redact: link.redact });
			fake.last.open();
			fake.last.receive(welcome);
			fake.last.receive({ type: "read", requestId: "r1", read: "status" });
			// The hello, the factory reach after the welcome, then the reply.
			await vi.waitFor(() => expect(fake.last.sent).toHaveLength(3));
			const reply = JSON.parse(fake.last.sent[2] ?? "") as {
				result: { data: { tickets: Array<{ displayRef?: string }> } };
			};
			expect(reply.result.data.tickets.map((t) => t.displayRef)).toEqual([undefined, "geut/otto#7"]);
		} finally {
			await factory.stop();
		}
	});

	it("never dials an Otto URL that holds the token only once a client reads it", () => {
		const redactor = new Redactor();
		redactor.add(SECRET);
		const { fake } = start({
			url: `ws://otto.test/bridge?t=${SECRET.slice(0, 5)}\t${SECRET.slice(5)}`,
			redact: redactor.redact,
			holdsSecret: redactor.inUrl,
		});
		expect(fake.sockets).toHaveLength(0);
	});

	it("never dials an Otto URL that holds the token", () => {
		const lines: string[] = [];
		const { fake, statuses } = start({
			url: `ws://otto.test/bridge?t=${SECRET}`,
			redact: redactor(),
			log: (line) => lines.push(line),
		});
		expect(fake.sockets).toHaveLength(0);
		expect(statuses.at(-1)).toBe("stopped");
		expect(lines.join("\n")).toMatch(/contains the factory token/);
		expect(lines.join("\n")).not.toContain(SECRET);
	});
});
