// The Factory view read: every page of open tickets, the running agents and the details of the tickets that wait on the
// owner, as one coherent picture, or no picture at all.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { FactoryView, type JudgmentEvent } from "@otto/core/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventState } from "../src/event-state.ts";
import { Factory, MAX_VIEW_BYTES, MAX_VIEW_DETAILS, MAX_VIEW_PAGES } from "../src/factory.ts";
import { EventFollower } from "../src/follower.ts";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
	ticketSummary,
} from "./fake-factory.ts";

const AT = "2026-12-18T10:00:00.000Z";
const OPEN = "/v1/tickets?status=open&limit=200";
const keyOf = (n: number) => `geut-otto-${n}-${n.toString(16).padStart(8, "0")}`;
const isView = compile(FactoryView).check;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0).reverse()) await run();
});

async function setUp() {
	const fake = await startFakeFactory();
	cleanup.push(() => fake.stop());
	const factory = new Factory({ url: new URL(fake.url), token: FACTORY_TOKEN });
	return { fake, factory };
}

type Listed = { n: number; status: string; attention?: unknown[]; fields?: Record<string, unknown> };
/** List these tickets as open, and serve each one's detail in the same state. */
function serve(fake: FakeFactory, tickets: Listed[], pageSize?: number): void {
	fake.listOpen(
		tickets.map(({ n, status, fields }) =>
			ticketSummary(keyOf(n), AT, { status, needsUser: status !== "active" && status !== "queued", ...fields }),
		),
		pageSize,
	);
	for (const { n, status, attention } of tickets) setTicket(fake, keyOf(n), { status, updatedAt: AT, attention });
}
const active = (count: number, from = 1): Listed[] =>
	Array.from({ length: count }, (_, i) => ({ n: from + i, status: "active" }));
const steady = () => 7;

describe("the Factory view read", () => {
	it("gives every open ticket with its links, what waits on the owner, and the running agents", async () => {
		const { fake, factory } = await setUp();
		serve(fake, [
			{ n: 1, status: "active" },
			{ n: 2, status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] },
			{ n: 3, status: "paused", attention: [attentionItem("l1", "policy_limit")] },
			{
				n: 4,
				status: "ready_for_handoff",
				fields: { pullRequest: { url: "https://github.com/geut/otto/pull/4", state: "open" } },
			},
			// Answered already: it still says it needs the owner, but nothing is open.
			{ n: 5, status: "waiting_for_user", attention: [attentionItem("q5", "agent_question", "answered")] },
		]);
		const before = Date.now();
		const got = await factory.view(steady);
		if (!got.ok) throw new Error(got.why);
		expect(isView(got.view)).toBe(true);
		expect(got.view.readAt).toBeGreaterThanOrEqual(before);
		const fingerprint = expect.stringMatching(/^[0-9a-f]{64}$/);
		expect(got.view.tickets.map(({ key, issue, pullRequest, waiting }) => [key, issue, pullRequest, waiting])).toEqual([
			[keyOf(1), "https://github.com/geut/otto/issues/9", undefined, null],
			[
				keyOf(2),
				"https://github.com/geut/otto/issues/9",
				undefined,
				{ kind: "question", identity: fingerprint, question: "agent_question q1?" },
			],
			[
				keyOf(3),
				"https://github.com/geut/otto/issues/9",
				undefined,
				{ kind: "limit", identity: fingerprint, question: "policy_limit l1?" },
			],
			[
				keyOf(4),
				"https://github.com/geut/otto/issues/9",
				"https://github.com/geut/otto/pull/4",
				{ kind: "handoff", identity: fingerprint, question: null },
			],
			[keyOf(5), "https://github.com/geut/otto/issues/9", undefined, null],
		]);
		expect(got.view.agents.map(({ runId }) => runId)).toEqual(["run-1"]);
		// The list and the agents twice, and the detail of only the tickets that need the owner.
		expect(fake.requests.map(({ method, path }) => `${method} ${path}`).toSorted()).toEqual(
			[OPEN, OPEN, "/v1/agents", "/v1/agents", ...[2, 3, 4, 5].map((n) => `/v1/tickets/${keyOf(n)}`)]
				.map((path) => `GET ${path}`)
				.toSorted(),
		);
		expect(JSON.stringify(got.view)).not.toContain("/home/owner");
	});

	it("carries the same fingerprint as the judgment event for the same ticket state", async () => {
		const { fake, factory } = await setUp();
		serve(fake, [
			{ n: 2, status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] },
			{ n: 3, status: "failed" },
		]);
		const judgments: JudgmentEvent[] = [];
		const follower = new EventFollower({
			factory,
			state: new EventState(join(mkdtempSync(join(tmpdir(), "otto-view-")), "events.json")),
			onJudgment: (judgment) => judgments.push(judgment),
		});
		cleanup.push(() => follower.stop());
		follower.start();
		await vi.waitFor(() => expect(fake.streams).toBe(1));
		fake.emit("runtime_terminal", keyOf(2));
		fake.emit("worktree_failed", keyOf(3));
		await vi.waitFor(() => expect(judgments).toHaveLength(2));
		const got = await factory.view(steady);
		const items = got.ok ? got.view.tickets.map(({ waiting }) => waiting) : [];
		expect(items.map((item) => (item === null || item === "unknown" ? item : item.identity))).toEqual(
			judgments.map(({ identity }) => identity),
		);
	});

	it("lets only whole https: URLs without credentials or the token across as links", async () => {
		const { fake, factory } = await setUp();
		const bad = [
			"geut/otto#7",
			"/home/owner/ticket.json",
			"file:///home/owner/ticket.json",
			"http://github.com/geut/otto/issues/1",
			"javascript:alert(1)",
			"https://user:pass@github.com/geut/otto/issues/1",
			`https://github.com/?t=${FACTORY_TOKEN}`,
			`https://github.com/${"x".repeat(3000)}`,
			null,
			7,
		];
		serve(
			fake,
			bad.map((url, i) => ({ n: i + 1, status: "active", fields: { sourceRef: url, pullRequest: { url } } })),
		);
		const got = await factory.view(steady);
		if (!got.ok) throw new Error(got.why);
		expect(got.view.tickets).toHaveLength(bad.length);
		for (const ticket of got.view.tickets) {
			expect(ticket).not.toHaveProperty("issue");
			expect(ticket).not.toHaveProperty("pullRequest");
		}
		expect(JSON.stringify(got.view)).not.toContain(FACTORY_TOKEN);
	});

	it("has a ticket's detail that was asked for before it and answered after it read again", async () => {
		const { fake, factory } = await setUp();
		serve(fake, active(1));
		const path = `/v1/tickets/${keyOf(1)}`;
		const reads = () => fake.requests.filter((request) => request.path === path).length;
		const signal = new AbortController().signal;

		// Opened after the view, and shown by the overlapping answer: read again, it is known to be newer.
		const release = fake.hold(path);
		const late = factory.ticketState(keyOf(1), signal);
		await vi.waitFor(() => expect(reads()).toBe(1));
		const first = await factory.view(steady);
		if (!first.ok) throw new Error(first.why);
		setTicket(fake, keyOf(1), { status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] });
		release();
		const opened = await late;
		if (!opened.ok) throw new Error("not read");
		expect(opened.data.attention).toMatchObject([{ id: "q1", status: "open" }]);
		expect(opened.data.readAt).toBeGreaterThan(first.view.readAt);
		expect(reads()).toBe(2);

		// Open when the factory made its answer, and over by the view: the overlapping answer isn't believed.
		const body = {
			...ticketSummary(keyOf(1), AT, { status: "waiting_for_user" }),
			attention: [attentionItem("q1", "agent_question")],
		};
		fake.set(path, { body, delayMs: 300 });
		const stale = factory.ticketState(keyOf(1), signal);
		await vi.waitFor(() => expect(reads()).toBe(3));
		setTicket(fake, keyOf(1), { status: "active", updatedAt: AT });
		expect((await factory.view(steady)).ok).toBe(true);
		const after = await stale;
		if (!after.ok) throw new Error("not read");
		expect(after.data.attention).toEqual([]);
		expect(reads()).toBe(4);
	});

	it("is ordered before a ticket's detail read next, though the bridge's clock is set back in between", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		cleanup.push(() => void vi.useRealTimers());
		const { fake, factory } = await setUp();
		serve(fake, active(1));
		const first = await factory.view(steady);
		if (!first.ok) throw new Error(first.why);
		vi.setSystemTime(Date.now() - 60_000);
		fake.requests.splice(0);
		setTicket(fake, keyOf(1), { status: "waiting_for_user", attention: [attentionItem("q1", "agent_question")] });
		const got = await factory.ticketState(keyOf(1));
		if (!got.ok) throw new Error("not read");
		expect(got.data.readAt).toBeGreaterThan(first.view.readAt);
		expect((await factory.read("ticket", { ticket: keyOf(1) })).ok).toBe(true);
		// The detail and the runs, once for each of the two.
		expect(fake.requests).toHaveLength(4);
		serve(fake, active(1));
		const next = await factory.view(steady);
		if (!next.ok) throw new Error(next.why);
		expect(next.view.readAt).toBeGreaterThan(got.data.answeredAt);
	});

	it("is of a later time than all an earlier process gave", async () => {
		const { fake } = await setUp();
		serve(fake, active(1));
		const stampedAt = Date.now() + 60_000;
		const factory = new Factory({ url: new URL(fake.url), token: FACTORY_TOKEN, stampedAt });
		const got = await factory.view(steady);
		if (!got.ok) throw new Error(got.why);
		expect(got.view.readAt).toBeGreaterThan(stampedAt);
	});

	it("has a ticket's detail that every view overlaps read a few times, no more", async () => {
		const { fake } = await setUp();
		serve(fake, active(1));
		const path = `/v1/tickets/${keyOf(1)}`;
		const factory: Factory = new Factory({
			url: new URL(fake.url),
			token: FACTORY_TOKEN,
			fetch: async (input, init) => {
				const answer = await fetch(input, init);
				if (new URL(String(input)).pathname === path) await factory.view(steady);
				return answer;
			},
		});
		const reads = () => fake.requests.filter((request) => request.path === path).length;
		expect(await factory.ticketState(keyOf(1))).toMatchObject({ ok: false });
		expect(reads()).toBe(3);
		// Asked for as it is, it needs no order.
		expect((await factory.read("ticket", { ticket: keyOf(1) })).ok).toBe(true);
		expect(reads()).toBe(4);
	});

	it("links the issue by the detail's source when the summary has no link, under the same checks", async () => {
		const { fake, factory } = await setUp();
		const good = "https://github.com/geut/otto/issues/1";
		const sources = [good, "http://github.com/geut/otto/issues/2", `https://github.com/?t=${FACTORY_TOKEN}`];
		serve(
			fake,
			sources.map((_, i) => ({ n: i + 1, status: "failed", fields: { sourceRef: `geut/otto#${i + 1}` } })),
		);
		for (const [i, url] of sources.entries()) {
			const fields = { sourceRef: `geut/otto#${i + 1}`, source: { url } };
			setTicket(fake, keyOf(i + 1), { status: "failed", updatedAt: AT, fields });
		}
		const got = await factory.view(steady);
		if (!got.ok) throw new Error(got.why);
		expect(got.view.tickets.map(({ issue }) => issue)).toEqual([good, undefined, undefined]);
	});

	it("reads every page while the event stream's revision stands still", async () => {
		const { fake, factory } = await setUp();
		serve(fake, active(5), 2);
		const got = await factory.view(steady);
		expect(got.ok && got.view.tickets.map(({ key }) => key)).toEqual([1, 2, 3, 4, 5].map(keyOf));
	});

	it.each([
		[
			"the revision moved",
			() =>
				(
					(n) => () =>
						n++
				)(1),
			/changed while it was read/,
		],
		["the events aren't followed", () => () => undefined, /events aren't followed/],
	])("isn't coherent over several pages when %s, but one page is", async (_name, revision, why) => {
		const { fake, factory } = await setUp();
		serve(fake, active(3), 2);
		expect(await factory.view(revision())).toMatchObject({ ok: false, retry: true, why: expect.stringMatching(why) });
		serve(fake, active(2), 2);
		expect((await factory.view(revision())).ok).toBe(true);
	});

	it("isn't coherent when the list changed between two pages, though no event told of it", async () => {
		const { fake, factory } = await setUp();
		serve(fake, active(3), 1);
		const release = fake.hold(`${OPEN}&cursor=1`);
		const reading = factory.view(steady);
		await vi.waitFor(() => expect(fake.requests.some(({ path }) => path === `${OPEN}&cursor=1`)).toBe(true));
		// Ticket 1, on the first page, closes: the second page now skips ticket 2.
		serve(fake, active(2, 2), 1);
		release();
		expect(await reading).toMatchObject({
			ok: false,
			retry: true,
			why: expect.stringMatching(/changed while it was read/),
		});
		const got = await factory.view(steady);
		expect(got.ok && got.view.tickets.map(({ key }) => key)).toEqual([2, 3].map(keyOf));
	});

	it("isn't coherent when the agents were read before a change and the tickets after it, on one page too", async () => {
		const { fake, factory } = await setUp();
		const agent = (runId: string, n: number) => ({
			activity: "reading",
			model: "m",
			paneName: "work-01",
			runId,
			sessionFile: null,
			stage: "work",
			startedAt: AT,
			task: null,
			ticket: keyOf(n),
		});
		serve(fake, active(2));
		fake.set("/v1/agents", { body: { items: [agent("run-1", 1), agent("run-2", 2)] } });
		const release = fake.hold(OPEN);
		const reading = factory.view(steady);
		await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Ticket 2's run finishes and the ticket closes, once the agents were answered and before the tickets are.
		fake.set("/v1/agents", { body: { items: [agent("run-1", 1)] } });
		serve(fake, active(1));
		release();
		expect(await reading).toMatchObject({
			ok: false,
			retry: true,
			why: expect.stringMatching(/changed while it was read/),
		});
		const got = await factory.view(steady);
		expect(got.ok && got.view.agents.map(({ runId }) => runId)).toEqual(["run-1"]);
	});

	it("is coherent when only the agents' order or activity moved", async () => {
		const { fake } = await setUp();
		serve(fake, active(1));
		const agents = ["run-1", "run-2"].map((runId) => ({
			activity: null as string | null,
			model: "m",
			paneName: null,
			runId,
			sessionFile: null,
			stage: "work",
			startedAt: AT,
			task: null,
			ticket: keyOf(1),
		}));
		let answered = 0;
		const factory = new Factory({
			url: new URL(fake.url),
			token: FACTORY_TOKEN,
			fetch: async (input, init) => {
				if (`${input}`.endsWith("/v1/agents")) {
					answered += 1;
					fake.set("/v1/agents", {
						body: { items: agents.toReversed().map((agent) => ({ ...agent, activity: `step ${answered}` })) },
					});
					agents.reverse();
				}
				return fetch(input, init);
			},
		});
		expect((await factory.view(steady)).ok).toBe(true);
		expect(answered).toBe(2);
	});

	it("reads all but the details twice, and never more than its caps", async () => {
		const { fake, factory } = await setUp();
		const count = MAX_VIEW_DETAILS + 5;
		serve(
			fake,
			Array.from({ length: count }, (_, i) => ({ n: i + 1, status: "failed" })),
			count / MAX_VIEW_PAGES,
		);
		expect((await factory.view(steady)).ok).toBe(true);
		expect(fake.requests).toHaveLength(2 * (MAX_VIEW_PAGES + 1) + MAX_VIEW_DETAILS);
	});

	it("given up on, gives no view at once, and doesn't say the factory is down", async () => {
		const fake = await startFakeFactory();
		cleanup.push(() => fake.stop());
		const reach: boolean[] = [];
		const factory = new Factory({
			url: new URL(fake.url),
			token: FACTORY_TOKEN,
			onReach: (reachable) => reach.push(reachable),
		});
		cleanup.push(fake.hold("/v1/agents"));
		const given = new AbortController();
		const reading = factory.view(steady, given.signal);
		await vi.waitFor(() => expect(reach).toEqual([true]));
		await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
		given.abort();
		expect((await reading).ok).toBe(false);
		expect(reach).toEqual([true]);
	});

	it("isn't coherent when a ticket is on two pages", async () => {
		const { fake, factory } = await setUp();
		serve(fake, [...active(2), ...active(1)], 1);
		expect(await factory.view(steady)).toMatchObject({ ok: false, retry: true });
	});

	it("stops at its page cap, and says so", async () => {
		const { fake, factory } = await setUp();
		serve(fake, active(MAX_VIEW_PAGES), 1);
		expect((await factory.view(steady)).ok).toBe(true);
		serve(fake, active(MAX_VIEW_PAGES + 1), 1);
		const before = fake.requests.length;
		// Trying again at once would find the same.
		expect(await factory.view(steady)).toMatchObject({
			ok: false,
			retry: false,
			why: expect.stringContaining(`more than ${MAX_VIEW_PAGES} pages`),
		});
		expect(fake.requests.length - before).toBe(MAX_VIEW_PAGES + 1);
	});

	it("marks what a ticket past the detail cap waits for as unknown, and reads no more than the cap", async () => {
		const { fake, factory } = await setUp();
		const count = MAX_VIEW_DETAILS + 3;
		serve(
			fake,
			Array.from({ length: count }, (_, i) => ({ n: i + 1, status: "failed" })),
		);
		const got = await factory.view(steady);
		const waiting = got.ok ? got.view.tickets.map((ticket) => ticket.waiting) : [];
		expect(waiting.filter((item) => item === "unknown")).toHaveLength(3);
		expect(waiting.filter((item) => item !== "unknown" && item?.kind === "failure")).toHaveLength(MAX_VIEW_DETAILS);
		expect(fake.requests).toHaveLength(4 + MAX_VIEW_DETAILS);
		expect(fake.requests.every(({ method }) => method === "GET")).toBe(true);
	});

	it("isn't sent when it is too large for Otto to keep", async () => {
		const { fake, factory } = await setUp();
		serve(fake, [{ n: 1, status: "active", fields: { title: "é".repeat(MAX_VIEW_BYTES / 2) } }]);
		expect(await factory.view(steady)).toMatchObject({ ok: false, retry: false, why: expect.stringMatching(/large/) });
	});

	it.each<[string, (fake: FakeFactory) => void, RegExp]>([
		["the second page breaks off", (fake) => fake.set(`${OPEN}&cursor=1`, { destroy: true }), /can't be reached/],
		["the second page is an error", (fake) => fake.set(`${OPEN}&cursor=1`, { status: 500 }), /answered 500/],
		["the agents break off", (fake) => fake.set("/v1/agents", { destroy: true }), /can't be reached/],
		["a detail breaks off", (fake) => fake.set(`/v1/tickets/${keyOf(1)}`, { destroy: true }), /can't be reached/],
		[
			"a detail has another status than its summary",
			(fake) => setTicket(fake, keyOf(1), { status: "active", updatedAt: AT }),
			/changed while it was read/,
		],
		[
			"a detail was updated since its summary",
			(fake) => setTicket(fake, keyOf(1), { status: "failed", updatedAt: "2026-12-18T10:00:01.000Z" }),
			/changed while it was read/,
		],
		["a listed ticket has no detail", (fake) => fake.unset(`/v1/tickets/${keyOf(1)}`), /changed while it was read/],
	])("is no view at all when %s", async (_name, spoil, why) => {
		const { fake, factory } = await setUp();
		serve(
			fake,
			[
				{ n: 1, status: "failed" },
				{ n: 2, status: "active" },
			],
			1,
		);
		expect((await factory.view(steady)).ok).toBe(true);
		spoil(fake);
		expect(await factory.view(steady)).toMatchObject({ ok: false, retry: true, why: expect.stringMatching(why) });
	});

	it("reads nothing without a token", async () => {
		const { fake } = await setUp();
		const factory = new Factory({ url: new URL(fake.url), token: undefined });
		expect(await factory.view(steady)).toMatchObject({
			ok: false,
			retry: false,
			why: expect.stringMatching(/no factory token/),
		});
		expect(fake.requests).toEqual([]);
	});
});
