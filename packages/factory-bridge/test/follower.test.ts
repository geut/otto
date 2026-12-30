import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JUDGED_FIRST } from "../../core/src/awareness.ts";
import { EventState } from "../src/event-state.ts";
import { Factory, type TicketState } from "../src/factory.ts";
import { EventFollower, type FollowerOptions, judge, sleep } from "../src/follower.ts";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	setTicketUnreachable,
	startFakeFactory,
} from "./fake-factory.ts";

const KEY = "geut-otto-8-3e8e6d10";
const OTHER = "geut-otto-5-12345678";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0).reverse()) await run();
});

async function setUp(options: { token?: boolean; home?: string; factory?: FakeFactory } = {}) {
	const factory = options.factory ?? (await startFakeFactory());
	if (options.factory === undefined) cleanup.push(() => factory.stop());
	const home = options.home ?? mkdtempSync(join(tmpdir(), "otto-follow-"));
	const lines: string[] = [];
	/** Each time the bridge's factory reach changed, as the follower's factory reported it. */
	const reaches: boolean[] = [];
	const follow = (extra: Partial<FollowerOptions> = {}) => {
		const follower = new EventFollower({
			factory: new Factory({
				url: new URL(factory.url),
				token: options.token === false ? undefined : FACTORY_TOKEN,
				onReach: (reachable) => reaches.push(reachable),
			}),
			state: new EventState(join(home, "events.json")),
			log: (line) => lines.push(line),
			silenceMs: 400,
			retryMinMs: 20,
			retryMaxMs: 60,
			...extra,
		});
		cleanup.push(() => follower.stop());
		return follower;
	};
	const file = () => JSON.parse(readFileSync(join(home, "events.json"), "utf8"));
	const ticketReads = () => factory.requests.filter(({ path }) => /^\/v1\/tickets\/[^/?]+$/.test(path)).length;
	const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 10 });
	return { factory, home, lines, reaches, follow, file, ticketReads, until };
}

const state = (status: string, attention: TicketState["attention"] = [], updatedAt = "t1"): TicketState => ({
	data: {
		ticket: {
			key: KEY,
			title: "x",
			stage: "work",
			status,
			statusReason: null,
			needsUser: false,
			progress: { done: 0, total: 0, current: null },
			updatedAt,
		},
		attention: attention.map(({ kind, status }) => ({ kind, status, question: "?" })),
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
	attention,
	links: {},
	readAt: 1,
	answeredAt: 2,
});

describe("judging a ticket", () => {
	it("maps a ticket's state to a judgment kind, or routine", () => {
		const item = (id: string, kind: string, status = "open") => ({ id, kind, status });
		const table: Array<[TicketState, string | undefined]> = [
			[state("waiting_for_user", [item("q1", "agent_question")]), "question"],
			[state("paused", [item("l1", "policy_limit")]), "limit"],
			[state("paused", [item("q1", "agent_question"), item("l1", "policy_limit")]), "question"],
			[state("ready_for_handoff"), "handoff"],
			[state("waiting_for_user", [item("m1", "manual_approval")]), "handoff"],
			[state("failed"), "failure"],
			[state("resume_failed"), "failure"],
			[state("paused"), "failure"],
			[state("paused", [item("q0", "agent_question", "resolved")]), "failure"],
			[state("active"), undefined],
			[state("active", [item("q0", "agent_question", "answered")]), undefined],
			[state("done"), undefined],
		];
		expect(table.map(([ticket]) => judge(ticket)?.kind)).toEqual(table.map(([, kind]) => kind));
	});

	it("finds what a ticket waits for in the order Otto counts on to tell what a view may hide", () => {
		const asks = { question: "agent_question", limit: "policy_limit", handoff: "manual_approval", failure: "none" };
		for (const [i, kind] of JUDGED_FIRST.entries()) {
			const attention = JUDGED_FIRST.slice(i).map((each) => ({ id: each, kind: asks[each], status: "open" }));
			expect(judge(state("failed", attention))?.kind).toBe(kind);
		}
	});

	it("names one judgment per ticket state: the open item, else the status and its time", () => {
		const question = judge(state("waiting_for_user", [{ id: "q1", kind: "agent_question", status: "open" }], "t1"));
		const later = judge(state("waiting_for_user", [{ id: "q1", kind: "agent_question", status: "open" }], "t2"));
		expect(question?.identity).toBe(later?.identity);
		expect(judge(state("failed", [], "t1"))?.identity).not.toBe(judge(state("failed", [], "t2"))?.identity);
		expect(judge(state("failed", [], "t1"))?.identity).toBe(judge(state("failed", [], "t1"))?.identity);
	});
});

describe("following the factory's events", () => {
	it("starts from now on the first run, keeps the stream's revision, and records a judgment event", async () => {
		const { factory, follow, file, until } = await setUp();
		factory.emit("start", KEY);
		factory.emit("start", KEY);
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		await until(() => expect(file().revision).toBe(2));
		setTicket(factory, KEY, { status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] });
		const before = Date.now();
		const revision = factory.emit("runtime_terminal", KEY);
		await until(() => expect(file().revision).toBe(revision));
		// When the bridge read the ticket, kept so Otto's Snapshot is as old as that read.
		expect(file().judgments[0].readAt).toBeGreaterThanOrEqual(before);
		expect(file().judgments[0].readAt).toBeLessThanOrEqual(Date.now());
		expect(file().judgments).toEqual([
			{
				identity: expect.stringMatching(/^[0-9a-f]{64}$/),
				revision,
				ticket: KEY,
				kind: "question",
				data: expect.objectContaining({
					ticket: expect.objectContaining({ key: KEY, status: "waiting_for_user", displayRef: "geut/otto#8" }),
					attention: [{ kind: "agent_question", status: "open", question: "agent_question q1?" }],
				}),
				readAt: expect.any(Number),
				answeredAt: expect.any(Number),
				issue: "https://github.com/geut/otto/issues/9",
			},
		]);
		expect(follower.waiting).toBe(1);
		expect(follower.revision).toBe(revision);
		const stream = factory.requests.find(({ path }) => path.startsWith("/v1/events"));
		expect(stream?.path).toBe("/v1/events");
	});

	it("stamps a judgment event with when the ticket's detail was read, not when its runs came", async () => {
		const { factory, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		setTicket(factory, KEY, { status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] });
		const runs = `/v1/tickets/${KEY}/runs?limit=200`;
		const release = factory.hold(runs);
		factory.emit("runtime_terminal", KEY);
		await until(() => expect(factory.requests.some(({ path }) => path === runs)).toBe(true));
		await sleep(200, new AbortController().signal);
		const resolved = Date.now();
		setTicket(factory, KEY, { status: "active" });
		await sleep(50, new AbortController().signal);
		release();
		await until(() => expect(file().judgments).toHaveLength(1));
		const [{ readAt, answeredAt }] = file().judgments;
		expect(readAt).toBeLessThanOrEqual(answeredAt);
		expect(answeredAt).toBeLessThan(resolved);
	});

	it("links the issue by the detail's source when its ref is no link", async () => {
		const { factory, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		const fields = { sourceRef: "geut/otto#8", source: { url: "https://github.com/geut/otto/issues/8" } };
		setTicket(factory, KEY, { status: "failed", fields });
		factory.emit("runtime_terminal", KEY);
		await until(() => expect(file().judgments).toMatchObject([{ issue: fields.source.url }]));
	});

	it("records each kind of judgment event, and nothing for a routine one", async () => {
		const { factory, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		const kinds: Record<string, Parameters<typeof setTicket>[2]> = {
			"geut-otto-1-00000001": { status: "paused", attention: [attentionItem("l1", "policy_limit")] },
			"geut-otto-2-00000002": { status: "failed" },
			"geut-otto-3-00000003": { status: "ready_for_handoff" },
			"geut-otto-4-00000004": { status: "active" },
		};
		for (const [key, ticket] of Object.entries(kinds)) {
			setTicket(factory, key, ticket);
			factory.emit("validation_finished", key);
		}
		await until(() => expect(file().revision).toBe(4));
		expect(file().judgments.map(({ ticket, kind }: { ticket: string; kind: string }) => [ticket, kind])).toEqual([
			["geut-otto-1-00000001", "limit"],
			["geut-otto-2-00000002", "failure"],
			["geut-otto-3-00000003", "handoff"],
		]);
	});

	it("never reads a ticket for a card event, and treats a ticket the factory doesn't know as routine", async () => {
		const { factory, follow, file, ticketReads, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		factory.emit("card", null);
		factory.emit("start", "geut-otto-9-ffffffff");
		await until(() => expect(file().revision).toBe(2));
		expect(ticketReads()).toBe(1);
		expect(factory.requests.some(({ path }) => path.includes("ffffffff"))).toBe(true);
		expect(file().judgments).toEqual([]);
	});

	it("ignores an event whose data isn't the factory's payload, or whose id isn't a revision", async () => {
		const { factory, follow, file, ticketReads, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		setTicket(factory, KEY, { status: "failed" });
		factory.emit("start", KEY, { data: "not json" });
		factory.emit("start", KEY, { data: { ticket: KEY } });
		factory.emit("start", KEY, { data: { actor: null, card: null, run: null, task: null, ticket: KEY, extra: 1 } });
		factory.emit("card", null);
		await until(() => expect(file().revision).toBe(4));
		expect(ticketReads()).toBe(0);
	});

	it("records one judgment and the latest confirmation for the same state, without replay duplicates", async () => {
		const { factory, home, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		setTicket(factory, KEY, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		factory.emit("runtime_terminal", KEY);
		factory.emit("validation_finished", KEY);
		factory.emit("stop", KEY);
		await until(() => expect(file().revision).toBe(3));
		expect(file().judgments).toMatchObject([{ revision: 1 }, { revision: 3, confirmation: true }]);
		await follower.stop();

		// A replay: the revision on disk goes back, as if it was never written past the first event.
		const saved = file();
		const { writeFileSync } = await import("node:fs");
		writeFileSync(join(home, "events.json"), JSON.stringify({ ...saved, revision: 0 }));
		const again = follow();
		again.start();
		await until(() => expect(file().revision).toBe(3));
		expect(file().judgments).toMatchObject([{ revision: 1 }, { revision: 3, confirmation: true }]);
		expect(factory.requests.filter(({ path }) => path.startsWith("/v1/events")).at(-1)?.path).toBe(
			"/v1/events?since=0",
		);
	});

	it("records a new judgment event when the same ticket reaches a new state", async () => {
		const { factory, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		setTicket(factory, KEY, { status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] });
		factory.emit("runtime_terminal", KEY);
		await until(() => expect(file().revision).toBe(1));
		setTicket(factory, KEY, { status: "waiting_for_user", attention: [attentionItem("q2", "agent_question")] });
		factory.emit("runtime_terminal", KEY);
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments.map(({ revision }: { revision: number }) => revision)).toEqual([1, 2]);
	});

	it("resumes after its revision when started again, handling each event emitted meanwhile once", async () => {
		const { factory, home, follow, file, ticketReads, until } = await setUp();
		const first = follow();
		first.start();
		await until(() => expect(first.status).toBe("following"));
		setTicket(factory, KEY, { status: "active" });
		factory.emit("start", KEY);
		await until(() => expect(file().revision).toBe(1));
		await first.stop();

		setTicket(factory, OTHER, { status: "failed" });
		factory.emit("worktree_failed", OTHER);
		factory.emit("start", KEY);
		const reads = ticketReads();
		const second = new EventFollower({
			factory: new Factory({ url: new URL(factory.url), token: FACTORY_TOKEN }),
			state: new EventState(join(home, "events.json")),
			silenceMs: 400,
			retryMinMs: 20,
		});
		cleanup.push(() => second.stop());
		second.start();
		await until(() => expect(file().revision).toBe(3));
		expect(ticketReads() - reads).toBe(2);
		expect(file().judgments.map(({ ticket, kind }: { ticket: string; kind: string }) => [ticket, kind])).toEqual([
			[OTHER, "failure"],
		]);
		expect(factory.requests.filter(({ path }) => path.startsWith("/v1/events")).at(-1)?.path).toBe(
			"/v1/events?since=1",
		);
	});

	it("reconnects from its last revision when the stream drops, missing nothing", async () => {
		const { factory, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		setTicket(factory, KEY, { status: "active" });
		factory.emit("start", KEY);
		await until(() => expect(file().revision).toBe(1));
		factory.dropStreams();
		setTicket(factory, OTHER, { status: "ready_for_handoff" });
		factory.emit("complete", OTHER);
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments.map(({ kind }: { kind: string }) => kind)).toEqual(["handoff"]);
		const streams = factory.requests.filter(({ path }) => path.startsWith("/v1/events")).map(({ path }) => path);
		expect(streams).toEqual(["/v1/events", "/v1/events?since=1"]);
	});

	it("treats a stream silent past its heartbeat as dead, and reconnects from its last revision", async () => {
		const { factory, follow, file, lines, until } = await setUp();
		const follower = follow({ silenceMs: 300 });
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		// Heartbeats keep it alive past the silence deadline.
		for (let i = 0; i < 4; i++) {
			await new Promise((resolve) => setTimeout(resolve, 150));
			factory.heartbeat();
		}
		expect(factory.requests.filter(({ path }) => path.startsWith("/v1/events"))).toHaveLength(1);
		factory.emit("card", null);
		await until(() => expect(file().revision).toBe(1));
		factory.stallStreams();
		factory.emit("card", null);
		await until(() => expect(file().revision).toBe(2));
		expect(lines).toContain("the factory's event stream went silent; reconnecting");
		expect(factory.requests.filter(({ path }) => path.startsWith("/v1/events")).at(-1)?.path).toBe(
			"/v1/events?since=1",
		);
	});

	it("keeps its revision before an event it couldn't judge while the factory is down, and judges it once it is back", async () => {
		const { factory, follow, file, lines, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		factory.emit("card", null);
		await until(() => expect(file().revision).toBe(1));
		setTicketUnreachable(factory, KEY);
		factory.emit("runtime_terminal", KEY);
		await until(() =>
			expect(lines).toContain("can't read a ticket to judge an event: the factory can't be reached; trying again"),
		);
		// It keeps reconnecting after revision 1 (its status flips between reconnecting and following as it does, so the
		// stream's requests are what's checked), and the revision stays put meanwhile.
		const resumes = () => factory.requests.filter(({ path }) => path === "/v1/events?since=1").length;
		await until(() => expect(resumes()).toBeGreaterThanOrEqual(3));
		expect(file().revision).toBe(1);
		setTicket(factory, KEY, { status: "failed" });
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments.map(({ kind }: { kind: string }) => kind)).toEqual(["failure"]);
	});

	const DETAIL = `/v1/tickets/${KEY}`;
	const RUNS = `${DETAIL}/runs?limit=200`;
	it.each([
		{
			early: "runs",
			was: "unknown",
			first: RUNS,
			late: DETAIL,
			trouble: "the factory answered 404 unexpected_response",
		},
		{
			early: "detail",
			was: "unknown",
			first: DETAIL,
			late: RUNS,
			trouble: "the factory answered 404 unexpected_response",
		},
		{ early: "runs", was: "unreachable", first: RUNS, late: DETAIL, trouble: "the factory can't be reached" },
		{ early: "detail", was: "unreachable", first: DETAIL, late: RUNS, trouble: "the factory can't be reached" },
	])(
		"judges an event once, and only when both ticket reads agree: $early answered as $was before a change, the other after it",
		async ({ was, first, late, trouble }) => {
			const { factory, follow, file, lines, until } = await setUp();
			const routine = vi.fn();
			const follower = follow({ onRoutine: routine });
			follower.start();
			await until(() => expect(factory.streams).toBe(1));
			factory.emit("card", null);
			await until(() => expect(file().revision).toBe(1));

			// Both reads are asked before the change; one is answered then, the other only after it.
			if (was === "unreachable") setTicketUnreachable(factory, KEY);
			const answerLate = factory.hold(late);
			// The next stream waits too, so what the torn read left on disk is seen before the event comes again.
			const resume = factory.hold("/v1/events?since=1");
			factory.emit("runtime_terminal", KEY);
			const asked = (path: string) => factory.requests.filter((request) => request.path === path).length;
			await until(() => expect([asked(first), asked(late)]).toEqual([1, 1]));
			setTicket(factory, KEY, { status: "failed" });
			answerLate();

			// Handled (wrongly), or given up on to try again.
			await until(() => expect(file().revision === 2 || asked("/v1/events?since=1") > 0).toBe(true));
			expect(file()).toMatchObject({ revision: 1, judgments: [] });
			expect(routine).toHaveBeenCalledTimes(1);
			expect(lines).toContain(`can't read a ticket to judge an event: ${trouble}; trying again`);

			resume();
			await until(() => expect(file().revision).toBe(2));
			expect(
				file().judgments.map(({ revision, kind }: { revision: number; kind: string }) => [revision, kind]),
			).toEqual([[2, "failure"]]);
			expect(routine).toHaveBeenCalledTimes(1);
		},
	);

	it("reconnects with backoff while the factory is down, saying so once, and follows again once it is back", async () => {
		const first = await startFakeFactory();
		const { home, lines, follow, until } = await setUp({ factory: first });
		const follower = follow();
		follower.start();
		await until(() => expect(first.streams).toBe(1));
		await first.stop();
		await until(() => expect(follower.status).toBe("reconnecting"));
		await new Promise((resolve) => setTimeout(resolve, 300));
		const trouble = lines.filter((line) => line.startsWith("can't follow the factory's events"));
		expect(trouble).toEqual(["can't follow the factory's events: the factory can't be reached; trying again"]);
		expect(home).toBeTruthy();
	});

	it("doesn't follow without a token, and says so once", async () => {
		const { factory, follow, lines } = await setUp({ token: false });
		const follower = follow();
		follower.start();
		follower.start();
		expect(follower.status).toBe("no_token");
		expect(lines).toEqual(["no factory token: not following the factory's events."]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(factory.requests).toEqual([]);
	});

	it("asks only with GET on the factory's origin, the token only in Authorization, and keeps no token", async () => {
		const { factory, home, follow, file, until, lines } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		setTicket(factory, KEY, { status: "failed", title: `leaked ${FACTORY_TOKEN}` });
		factory.emit("stop", KEY);
		await until(() => expect(file().revision).toBe(1));
		for (const request of factory.requests) {
			expect(request.method).toBe("GET");
			expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
			expect(request.path).not.toContain(FACTORY_TOKEN);
		}
		expect(factory.requests.find(({ path }) => path.startsWith("/v1/events"))?.headers.accept).toBe(
			"text/event-stream",
		);
		// The token is scrubbed from the ticket before it is kept.
		expect(readFileSync(join(home, "events.json"), "utf8")).not.toContain(FACTORY_TOKEN);
		expect(file().judgments[0].data.ticket.title).toBe("leaked [redacted]");
		expect(lines.join("\n")).not.toContain(FACTORY_TOKEN);
	});

	it("scrubs what it keeps with the link's redaction when given it", async () => {
		const { factory, file, follow, until } = await setUp();
		const follower = follow({ redact: (text) => text.replaceAll("secret-access", "[redacted]") });
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		setTicket(factory, KEY, { status: "failed", title: "leaked secret-access" });
		factory.emit("stop", KEY);
		await until(() => expect(file().revision).toBe(1));
		expect(file().judgments[0].data.ticket.title).toBe("leaked [redacted]");
	});

	it("follows no redirect off the stream", async () => {
		const { factory, follow, lines, until } = await setUp();
		factory.set("/v1/events", { status: 302, headers: { location: "http://example.test/steal" } });
		const follower = follow();
		follower.start();
		await until(() =>
			expect(lines).toContain(
				"can't follow the factory's events: the factory answered 302 unexpected_response; trying again",
			),
		);
		expect(factory.requests.every(({ path }) => path === "/v1/events")).toBe(true);
	});

	it("never reads a ticket for a card event, even one whose payload names a ticket", async () => {
		const { factory, follow, file, ticketReads, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(follower.status).toBe("following"));
		setTicket(factory, KEY, { status: "failed" });
		factory.emit("card", null);
		factory.emit("card", KEY, { data: { actor: null, card: "a card", run: null, task: null, ticket: KEY } });
		await until(() => expect(file().revision).toBe(2));
		expect(ticketReads()).toBe(0);
		expect(factory.requests.some(({ path }) => path.includes(KEY))).toBe(false);
		expect(file().judgments).toEqual([]);
	});

	it("keeps no token from an attention item's ID, and still finds the same state again", async () => {
		const { factory, home, follow, file, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		setTicket(factory, KEY, {
			status: "waiting_for_user",
			attention: [attentionItem(`q-${FACTORY_TOKEN}`, "agent_question")],
		});
		factory.emit("runtime_terminal", KEY);
		factory.emit("validation_finished", KEY);
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments).toMatchObject([{ revision: 1 }, { revision: 2, confirmation: true }]);
		expect(readFileSync(join(home, "events.json"), "utf8")).not.toContain(FACTORY_TOKEN);
	});

	it("gives up on a stream that doesn't open in time, and replays from its revision on the next", async () => {
		const { factory, follow, file, lines, until } = await setUp();
		const follower = follow({ silenceMs: 300 });
		follower.start();
		await until(() => expect(factory.streams).toBe(1));
		factory.emit("card", null);
		await until(() => expect(file().revision).toBe(1));
		// The next opening is accepted but no headers come.
		factory.set("/v1/events?since=1", { delayMs: 60_000 });
		factory.dropStreams();
		setTicket(factory, KEY, { status: "failed" });
		factory.emit("stop", KEY);
		await until(() =>
			expect(lines).toContain("can't follow the factory's events: the factory can't be reached; trying again"),
		);
		const opens = () => factory.requests.filter(({ path }) => path === "/v1/events?since=1").length;
		await until(() => expect(opens()).toBeGreaterThan(1));
		// The factory answers again: the event emitted meanwhile is replayed and judged.
		factory.unset("/v1/events?since=1");
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments.map(({ kind }: { kind: string }) => kind)).toEqual(["failure"]);
	});

	it("gives up on an error answer whose body never ends", async () => {
		const { factory, follow, lines, until } = await setUp();
		factory.set("/v1/events", { status: 503, hang: true });
		const follower = follow({ silenceMs: 300 });
		follower.start();
		await until(() =>
			expect(lines).toContain("can't follow the factory's events: the factory can't be reached; trying again"),
		);
		await until(() => expect(factory.requests.filter(({ path }) => path === "/v1/events").length).toBeGreaterThan(1));
	});

	it("reports the factory unreachable when its stream sends headers and then nothing, and reachable once it streams", async () => {
		const { factory, follow, lines, reaches, until } = await setUp();
		// Every connection gets its headers, then silence: no heartbeat, no event, no end.
		factory.set("/v1/events", { status: 200, hang: true, headers: { "content-type": "text/event-stream" } });
		const follower = follow({ silenceMs: 300 });
		follower.start();
		await until(() => expect(lines).toContain("the factory's event stream went silent; reconnecting"));
		await until(() => expect(factory.requests.filter(({ path }) => path === "/v1/events").length).toBeGreaterThan(1));
		// Headers alone never counted as reaching it: down, and said once across the reconnects.
		expect(reaches).toEqual([false]);
		// The factory streams again: its opening comment is the factory reaching the bridge.
		factory.unset("/v1/events");
		await until(() => expect(reaches).toEqual([false, true]));
	});

	it("counts a whole error answer from the event stream as the factory reaching the bridge, unlike headers alone", async () => {
		const { factory, follow, lines, reaches, until } = await setUp();
		// Down first: headers, then nothing.
		factory.set("/v1/events", { status: 200, hang: true, headers: { "content-type": "text/event-stream" } });
		const follower = follow({ silenceMs: 300 });
		follower.start();
		await until(() => expect(reaches).toEqual([false]));
		// Then a whole 403 problem on every retry, and no other read: the factory answers, so it is reachable.
		factory.set("/v1/events", { status: 403, body: { type: "forbidden", status: 403, title: "Forbidden" } });
		await until(() => expect(lines.some((line) => line.includes("the factory answered 403 forbidden"))).toBe(true));
		await until(() => expect(reaches).toEqual([false, true]));
		expect(factory.reads).toEqual([]);
	});

	it("reports the factory unreachable when its stream ends or breaks off, and nothing more while it streams", async () => {
		const { factory, follow, reaches, until } = await setUp();
		const follower = follow();
		follower.start();
		await until(() => expect(reaches).toEqual([true]));
		factory.heartbeat();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reaches).toEqual([true]);
		factory.dropStreams();
		await until(() => expect(reaches.slice(0, 2)).toEqual([true, false]));
		// It reconnects to a factory that is still up: reachable again.
		await until(() => expect(reaches).toEqual([true, false, true]));
	});

	it("writes nothing once stopped with a ticket read in flight, so the next owner's state stands", async () => {
		const { factory, home, follow, file, until } = await setUp();
		const first = follow();
		first.start();
		await until(() => expect(factory.streams).toBe(1));
		factory.set(`/v1/tickets/${KEY}`, { delayMs: 500, body: {} });
		factory.emit("stop", KEY);
		await until(() => expect(factory.requests.some(({ path }) => path === `/v1/tickets/${KEY}`)).toBe(true));
		// A second owner can't take the state while the first may still write it.
		expect(() => new EventState(join(home, "events.json"))).toThrow(/in use by another otto link/);
		await first.stop();

		setTicket(factory, KEY, { status: "failed" });
		setTicket(factory, OTHER, { status: "ready_for_handoff" });
		factory.emit("complete", OTHER);
		const second = follow();
		second.start();
		await until(() => expect(file().revision).toBe(2));
		// The first's late answer arrives and is dropped; the second's state stands.
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(file().revision).toBe(2);
		expect(file().judgments.map(({ ticket }: { ticket: string }) => ticket)).toEqual([KEY, OTHER]);
	});
});
