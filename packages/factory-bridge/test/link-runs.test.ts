// `Link`'s side of parked calls, against `FakeSocket`: runs at most once, kept results, ack, cancel, drops, restarts.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunResult } from "@otto/core/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Journal } from "../src/journal.ts";
import { Link, type Runner } from "../src/link.ts";
import { Redactor } from "../src/redact.ts";
import { fakeSockets } from "./fake-socket.ts";

const journalFile = () => join(mkdtempSync(join(tmpdir(), "otto-runs-")), "journal.json");
const welcome = { type: "welcome", protocol: 5 };
const SECRET = "fct_runs-secret-token-0123456789";

let links: Link[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	for (const link of links) link.stop();
	links = [];
	vi.useRealTimers();
});

/** A runner the test finishes by hand: each start is recorded, with its finish and whether it was cancelled. */
function runner() {
	const started: Array<{
		requestId: string;
		action: string;
		params: unknown;
		deadline: number;
		finish: (result: RunResult) => void;
		cancelled: string[];
	}> = [];
	const run: Runner = (request) => {
		let finish!: (result: RunResult) => void;
		const result = new Promise<RunResult>((resolve) => (finish = resolve));
		const entry = { ...request, finish, cancelled: [] as string[] };
		started.push(entry);
		return request.action === "command"
			? {
					result,
					cancel: (reason = "Otto cancelled it") => {
						entry.cancelled.push(reason);
						finish({ ok: false, failure: { kind: "interrupted", detail: reason } });
					},
				}
			: { result };
	};
	return { run, started };
}

function start(options: { journal?: Journal; run?: Runner; log?: (line: string) => void } = {}) {
	const fake = fakeSockets();
	const journal = options.journal ?? new Journal(journalFile());
	const redactor = new Redactor();
	redactor.add(SECRET);
	const link = new Link({
		url: "ws://otto.test/bridge",
		journal,
		socket: fake.factory,
		redact: redactor.redact,
		...(options.run ? { run: options.run } : {}),
		...(options.log ? { log: options.log } : {}),
	});
	links.push(link);
	link.start();
	return { link, fake, journal };
}

const run = (requestId: string, action = "command", params: unknown = { command: "npm test" }) => ({
	type: "run",
	requestId,
	action,
	params,
	deadline: Date.now() + 600_000,
});
const results = (socket: { messages(): Array<{ type: string } | undefined> }) =>
	socket.messages().filter((message) => message?.type === "result");
const output: RunResult = { ok: true, data: { exitCode: 0, output: "all green" } };

describe("Link runs", () => {
	it("runs a request once, journals it, and sends its result", async () => {
		const { run: runFn, started } = runner();
		const { fake, journal } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("r1"));
		expect(started.map(({ requestId, action, params }) => [requestId, action, params])).toEqual([
			["r1", "command", { command: "npm test" }],
		]);
		expect(journal.run("r1")?.status).toBe("running");
		started[0]?.finish(output);
		await vi.advanceTimersByTimeAsync(0);
		expect(results(fake.last)).toEqual([{ type: "result", requestId: "r1", result: output }]);
		expect(journal.run("r1")).toMatchObject({ status: "done", result: output });
	});

	it("sends a kept result again for a request already done, and ignores one still running", async () => {
		const { run: runFn, started } = runner();
		const { fake } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("r1"));
		fake.last.receive(run("r1"));
		expect(started).toHaveLength(1);
		expect(results(fake.last)).toEqual([]);
		started[0]?.finish(output);
		await vi.advanceTimersByTimeAsync(0);
		fake.last.receive(run("r1"));
		expect(started).toHaveLength(1);
		expect(results(fake.last)).toEqual([
			{ type: "result", requestId: "r1", result: output },
			{ type: "result", requestId: "r1", result: output },
		]);
	});

	it("keeps a result finished while the link was down, and sends it when Otto resends the run", async () => {
		const { run: runFn, started } = runner();
		const { fake } = start({ run: runFn });
		const first = fake.last;
		first.open();
		first.receive(welcome);
		first.receive(run("r1"));
		first.drop();
		started[0]?.finish(output);
		await vi.advanceTimersByTimeAsync(0);
		expect(results(first)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_000);
		const second = fake.last;
		expect(second).not.toBe(first);
		second.open();
		second.receive(welcome);
		// Nothing goes unasked: Otto's resend pulls the kept result.
		expect(results(second)).toEqual([]);
		second.receive(run("r1"));
		expect(results(second)).toEqual([{ type: "result", requestId: "r1", result: output }]);
		expect(started).toHaveLength(1);
	});

	it("ignores run, ack and cancel before Otto's welcome", async () => {
		const { run: runFn, started } = runner();
		const { fake, journal } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(run("r1"));
		fake.last.receive({ type: "cancel", requestId: "r1" });
		await vi.advanceTimersByTimeAsync(0);
		expect(started).toEqual([]);
		expect(journal.run("r1")).toBeUndefined();
	});

	it("stops a running command on cancel, and keeps its result", async () => {
		const { run: runFn, started } = runner();
		const { fake, journal } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("r1"));
		fake.last.receive({ type: "cancel", requestId: "r1" });
		await vi.advanceTimersByTimeAsync(0);
		expect(started[0]?.cancelled).toEqual(["Otto cancelled it"]);
		const stopped = { ok: false, failure: { kind: "interrupted", detail: "Otto cancelled it" } };
		expect(results(fake.last)).toEqual([{ type: "result", requestId: "r1", result: stopped }]);
		expect(journal.run("r1")).toMatchObject({ status: "done", result: stopped });
	});

	it("can't call back a factory action already sent: cancel leaves it, and its result is kept", async () => {
		const { run: runFn, started } = runner();
		const { fake, journal } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("a1", "factory_retry", { ticket: "geut/otto#9" }));
		fake.last.receive({ type: "cancel", requestId: "a1" });
		const accepted: RunResult = { ok: true, data: { message: "retrying", revision: 4, ticket: "k-00000000" } };
		started[0]?.finish(accepted);
		await vi.advanceTimersByTimeAsync(0);
		expect(results(fake.last)).toEqual([{ type: "result", requestId: "a1", result: accepted }]);
		expect(journal.run("a1")?.status).toBe("done");
	});

	it("marks a result acknowledged on ack", async () => {
		const { run: runFn, started } = runner();
		const { fake, journal } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("r1"));
		started[0]?.finish(output);
		await vi.advanceTimersByTimeAsync(0);
		fake.last.receive({ type: "ack", requestId: "r1", outcome: "delivered" });
		expect(journal.run("r1")).toMatchObject({ status: "done", acked: true });
	});

	it("refuses a run whose deadline already passed, without running it", async () => {
		const { run: runFn, started } = runner();
		const { fake } = start({ run: runFn });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive({ ...run("late"), deadline: Date.now() - 1 });
		await vi.advanceTimersByTimeAsync(0);
		expect(started).toEqual([]);
		expect(results(fake.last)).toMatchObject([
			{ type: "result", requestId: "late", result: { ok: false, failure: { kind: "refused" } } },
		]);
	});

	it("refuses every run when it has no runner", async () => {
		const { fake } = start();
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("r1"));
		await vi.advanceTimersByTimeAsync(0);
		expect(results(fake.last)).toMatchObject([{ result: { ok: false, failure: { kind: "refused" } } }]);
	});

	it("scrubs the token from a result and from its log lines", async () => {
		const lines: string[] = [];
		const { run: runFn, started } = runner();
		const { fake } = start({ run: runFn, log: (line) => lines.push(line) });
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("a1", "factory_start", { ref: "geut/otto#7" }));
		started[0]?.finish({ ok: true, data: { message: `started with ${SECRET}`, revision: 1, ticket: "k" } });
		await vi.advanceTimersByTimeAsync(0);
		expect(results(fake.last)).toEqual([
			{
				type: "result",
				requestId: "a1",
				result: { ok: true, data: { message: "started with [redacted]", revision: 1, ticket: "k" } },
			},
		]);
		expect(fake.last.sent.join("\n")).not.toContain(SECRET);
		expect(lines.join("\n")).not.toContain(SECRET);
	});
});

describe("Link runs across a restart", () => {
	it("keeps a result with the token redacted, so a resend after the token changed still shows none of it", async () => {
		const file = journalFile();
		const one = runner();
		const first = start({ journal: new Journal(file), run: one.run });
		first.fake.last.open();
		first.fake.last.receive(welcome);
		first.fake.last.receive(run("a1", "factory_start", { ref: "geut/otto#7" }));
		one.started[0]?.finish({ ok: true, data: { message: `echo ${SECRET}`, revision: 1, ticket: "k" } });
		await vi.advanceTimersByTimeAsync(0);
		first.link.stop();
		expect(readFileSync(file, "utf8")).not.toContain(SECRET);

		// Restarted with another token (or none): its redactor knows nothing of the old one.
		const fake = fakeSockets();
		const second = new Link({ url: "ws://otto.test/bridge", journal: new Journal(file), socket: fake.factory });
		links.push(second);
		second.start();
		fake.last.open();
		fake.last.receive(welcome);
		fake.last.receive(run("a1", "factory_start", { ref: "geut/otto#7" }));
		expect(results(fake.last)).toEqual([
			{
				type: "result",
				requestId: "a1",
				result: { ok: true, data: { message: "echo [redacted]", revision: 1, ticket: "k" } },
			},
		]);
		expect(fake.last.sent.join("\n")).not.toContain(SECRET);
	});

	it("sends a kept result again after a restart, and never runs it again", async () => {
		const file = journalFile();
		const one = runner();
		const first = start({ journal: new Journal(file), run: one.run });
		first.fake.last.open();
		first.fake.last.receive(welcome);
		first.fake.last.receive(run("r1"));
		one.started[0]?.finish(output);
		await vi.advanceTimersByTimeAsync(0);
		first.link.stop();

		const two = runner();
		const second = start({ journal: new Journal(file), run: two.run });
		second.fake.last.open();
		second.fake.last.receive(welcome);
		second.fake.last.receive(run("r1"));
		expect(two.started).toEqual([]);
		expect(results(second.fake.last)).toEqual([{ type: "result", requestId: "r1", result: output }]);
	});

	it("reports a command cut off by a restart as interrupted, and doesn't run it again", async () => {
		const file = journalFile();
		const one = runner();
		const first = start({ journal: new Journal(file), run: one.run });
		first.fake.last.open();
		first.fake.last.receive(welcome);
		first.fake.last.receive(run("r1"));
		// The process dies: no stop, no result. The next one reads the journal as it was left.
		links = links.filter((link) => link !== first.link);

		const two = runner();
		const second = start({ journal: new Journal(file), run: two.run });
		second.fake.last.open();
		second.fake.last.receive(welcome);
		second.fake.last.receive(run("r1"));
		expect(two.started).toEqual([]);
		expect(results(second.fake.last)).toMatchObject([
			{ type: "result", requestId: "r1", result: { ok: false, failure: { kind: "interrupted" } } },
		]);
		first.link.stop();
	});

	it("sends a factory action cut off by a restart again, with the same request ID, once", async () => {
		const file = journalFile();
		const one = runner();
		const first = start({ journal: new Journal(file), run: one.run });
		first.fake.last.open();
		first.fake.last.receive(welcome);
		first.fake.last.receive(run("a1", "factory_reply", { ticket: "geut/otto#9", answer: "yes" }));
		links = links.filter((link) => link !== first.link);

		const two = runner();
		const second = start({ journal: new Journal(file), run: two.run });
		expect(two.started.map(({ requestId, action }) => [requestId, action])).toEqual([["a1", "factory_reply"]]);
		second.fake.last.open();
		second.fake.last.receive(welcome);
		second.fake.last.receive(run("a1", "factory_reply", { ticket: "geut/otto#9", answer: "yes" }));
		expect(two.started).toHaveLength(1);
		const accepted: RunResult = { ok: true, data: { message: "answered", revision: 9, ticket: "k" } };
		two.started[0]?.finish(accepted);
		await vi.advanceTimersByTimeAsync(0);
		expect(results(second.fake.last)).toEqual([{ type: "result", requestId: "a1", result: accepted }]);
		first.link.stop();
	});
});
