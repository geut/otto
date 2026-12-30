// What Otto tells its owner of the factory unasked: the decision, as a pure function, and Otto applying it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Storage, type Wake } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AwarenessValue,
	type Change,
	MAX_OPEN_ITEMS,
	MAX_SETTLED,
	seeJudgment,
	seeView,
	updateText,
} from "../src/awareness.ts";
import { Conversation, type OttoPrincipal } from "../src/conversation.ts";
import { Otto } from "../src/otto.ts";
import type { FactoryView, JudgmentEvent, JudgmentKind, ViewTicket } from "../src/protocol.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const NOW = 1_000_000;
const NONE: AwarenessValue = { open: [], settled: [] };
const id = (n: number) => n.toString(16).padStart(64, "0");
const key = (n: number) => `geut-otto-${n}-0badc0de`;
const issue = (n: number) => `https://github.com/geut/otto/issues/${n}`;
const PULL = "https://github.com/geut/otto/pull/90";

type Waits = ViewTicket["waiting"];
const waits = (kind: JudgmentKind, identity: number, question: string | null = null): Waits => ({
	kind,
	identity: id(identity),
	question,
});
const STATUS: Record<JudgmentKind, string> = {
	question: "waiting_for_user",
	limit: "paused",
	handoff: "ready_for_handoff",
	failure: "failed",
};
const listed = (n: number, waiting: Waits, fields: Partial<ViewTicket> = {}): ViewTicket => ({
	key: key(n),
	displayRef: `geut/otto#${n}`,
	title: `Ticket ${n}`,
	stage: "work",
	status: waiting === null || waiting === "unknown" ? "active" : STATUS[waiting.kind],
	statusReason: null,
	needsUser: waiting !== null,
	progress: { done: 0, total: 1, current: null },
	updatedAt: "2026-12-18T10:00:00.000Z",
	issue: issue(n),
	waiting,
	...fields,
});
const view = (readAt: number, ...tickets: ViewTicket[]): FactoryView => ({ readAt, tickets, agents: [] });
const event = (revision: number, n: number, identity: number, question: string, readAt: number): JudgmentEvent => {
	const { waiting, issue, ...ticket } = listed(n, waits("question", identity, question));
	return {
		revision,
		ticket: key(n),
		kind: "question",
		identity: id(identity),
		data: {
			ticket,
			attention: [{ kind: "agent_question", status: "open", question }],
			runs: [],
			moreRuns: false,
			newerRuns: false,
		},
		readAt,
		...(issue === undefined ? {} : { issue }),
	};
};
/** Each change as `<change> <ticket> <kind>`. */
const told = (changes: readonly Change[]) =>
	changes.map(({ change, item }) => `${change} ${item.name.split("#")[1]} ${item.kind}`);

/** Views (one per step) seen in turn from nothing tracked: what each one tells. */
function seen(steps: ReadonlyArray<readonly ViewTicket[]>, initiative = 50) {
	let tracked: Readonly<AwarenessValue> = NONE;
	const tells = steps.map((tickets, i) => {
		const next = seeView(tracked, view(NOW + i, ...tickets), initiative);
		tracked = next.tracked;
		return told(next.changes);
	});
	return { tells, tracked };
}

describe("what a Factory view changes", () => {
	it("tells of each thing that waits once, and once when it is over", () => {
		for (const kind of ["question", "limit", "handoff", "failure"] as const) {
			const open = [listed(1, waits(kind, 1))];
			const { tells } = seen([[listed(1, null)], open, open, [listed(1, null)], [listed(1, null)], open]);
			expect(tells).toEqual([[], [`opened 1 ${kind}`], [], [`cleared 1 ${kind}`], [], []]);
		}
	});

	it("tells nothing of routine changes", () => {
		const states = ["queued", "active", "active"].map((status, done) => [
			listed(1, null, { status, progress: { done, total: 3, current: null }, updatedAt: `t${done}` }),
		]);
		expect(seen(states).tells.flat()).toEqual([]);
	});

	it("takes a status updated as the same item, still over once", () => {
		const { tells } = seen([[listed(1, waits("failure", 1))], [listed(1, waits("failure", 2))], [listed(1, null)]]);
		expect(tells).toEqual([["opened 1 failure"], [], ["cleared 1 failure"]]);
	});

	it("keeps the headline it told an item with while the item goes on under others, and none for a quiet one", () => {
		const failed = (identity: number, statusReason: string) => [
			listed(1, waits("failure", identity), { statusReason }),
		];
		const steps = [failed(1, "Out of memory"), failed(2, "Timed out"), failed(3, "Lost its worktree")];
		expect(seen(steps).tracked.open).toMatchObject([
			{
				headline: '[Ticket geut/otto#1 failed (status failed): "Lost its worktree".]',
				toldAs: '[Ticket geut/otto#1 failed (status failed): "Out of memory".]',
				reported: true,
			},
		]);
		// A handoff in the lowest band isn't told.
		const ready = (identity: number, statusReason: string) => [listed(1, waits("handoff", identity), { statusReason })];
		const [quiet] = seen([ready(1, "Done"), ready(2, "Done again")], 10).tracked.open;
		expect(quiet).toMatchObject({ reported: false });
		expect(quiet).not.toHaveProperty("toldAs");
	});

	it("takes another question, and a handoff after its approval, as new", () => {
		const asked = seen([[listed(1, waits("question", 1, "A?"))], [listed(1, waits("question", 2, "B?"))]]);
		expect(asked.tells).toEqual([["opened 1 question"], ["opened 1 question"]]);
		const approved = seen([[listed(1, waits("handoff", 1, "Ship?"))], [listed(1, waits("handoff", 2))]]);
		expect(approved.tells).toEqual([["opened 1 handoff"], ["opened 1 handoff"]]);
	});

	it("never takes an unread ticket, or one something earlier may hide, as over; a closed one is", () => {
		const failed = [listed(1, waits("failure", 1))];
		const { tells } = seen([failed, [listed(1, "unknown")], [listed(1, waits("question", 2, "A?"))], failed, []]);
		expect(tells).toEqual([
			["opened 1 failure"],
			[],
			["opened 1 question"],
			["cleared 1 question"],
			["cleared 1 failure"],
		]);
	});

	it("never takes an item read open after the view as over", () => {
		const { tracked } = seeJudgment(NONE, event(1, 1, 1, "A?", NOW + 5), 50);
		expect(seeView(tracked, view(NOW, listed(1, null)), 50)).toEqual({ tracked, changes: [] });
		expect(told(seeView(tracked, view(NOW + 6, listed(1, null)), 50).changes)).toEqual(["cleared 1 question"]);
	});

	it("tells by initiative's band, as of when it is seen", () => {
		const steps = [
			[
				listed(1, waits("question", 1, "A?")),
				listed(2, waits("handoff", 2)),
				listed(3, waits("handoff", 3, "Ship?")),
				listed(4, waits("failure", 4)),
			],
			[],
		];
		const low = ["opened 1 question", "opened 3 handoff", "opened 4 failure"];
		const all = ["opened 1 question", "opened 2 handoff", "opened 3 handoff", "opened 4 failure"];
		for (const n of [0, 19]) expect(seen(steps, n).tells).toEqual([low, []]);
		for (const n of [20, 39]) expect(seen(steps, n).tells).toEqual([all, []]);
		for (const n of [40, 100]) {
			expect(seen(steps, n).tells).toEqual([all, all.map((line) => line.replace("opened", "cleared"))]);
		}
		// Kept quiet when it opened: neither told later nor told over.
		const quiet = seeView(NONE, view(NOW, listed(2, waits("handoff", 2))), 10).tracked;
		expect(seeView(quiet, view(NOW + 1, listed(2, waits("handoff", 2))), 50).changes).toEqual([]);
		expect(seeView(quiet, view(NOW + 1), 50).changes).toEqual([]);
	});

	it("keeps what it tracks bounded, and doesn't tell again what it let go", () => {
		const many = Array.from({ length: MAX_OPEN_ITEMS + 5 }, (_, i) => listed(i + 1, waits("failure", i + 1)));
		const { tells, tracked } = seen([many, many]);
		expect(tells.map((lines) => lines.length)).toEqual([many.length, 0]);
		expect(tracked.open).toHaveLength(MAX_OPEN_ITEMS);
		// What it told of those it let go is kept while their tickets may still wait, and no longer.
		const evicted = (value: Readonly<AwarenessValue>) => value.evicted?.map(({ ticket }) => ticket);
		expect(evicted(tracked)).toEqual([1, 2, 3, 4, 5].map(key));
		const [, , , fourth, , ...rest] = many;
		const later = view(NOW + 5, listed(1, null), listed(2, waits("failure", 999)), listed(3, "unknown"), ...rest);
		expect(evicted(seeView(tracked, later, 50).tracked)?.slice(0, 1)).toEqual([key(3)]);
		expect(evicted(seeView(tracked, view(NOW + 5, ...(fourth === undefined ? [] : [fourth])), 50).tracked)).toEqual([
			key(4),
		]);
		expect(seeView(tracked, view(NOW + 5), 50).tracked).not.toHaveProperty("evicted");
		const settled = Array.from({ length: MAX_SETTLED }, (_, i) => ({ identity: id(10_000 + i), at: 1 }));
		const after = seeView({ open: tracked.open, settled }, view(NOW + 9), 50).tracked;
		expect(after.settled).toHaveLength(MAX_SETTLED);
		expect(after.settled.at(0)?.identity).toBe(id(10_000 + MAX_OPEN_ITEMS));
	});
});

describe("what a judgment event changes", () => {
	it("tells it once, and never again once it is over, unless read open after that", () => {
		const first = seeJudgment(NONE, event(1, 1, 1, "A?", NOW), 50);
		expect(first.tell).toBe(true);
		expect(seeJudgment(first.tracked, event(2, 1, 1, "A?", NOW + 1), 50).tell).toBe(false);
		const over = seeView(first.tracked, view(NOW + 5, listed(1, null)), 50).tracked;
		const late = seeJudgment(over, event(3, 1, 1, "A?", NOW + 4), 50);
		expect(late).toEqual({ tracked: over, tell: false });
		expect(seeJudgment(over, event(4, 1, 1, "A?", NOW + 6), 50).tell).toBe(true);
	});

	it("is out of date once a later view shows its ticket waits for nothing of its kind, though never seen before", () => {
		const failed = (identity: number, readAt: number) => ({
			...event(1, 1, identity, "A?", readAt),
			kind: "failure" as const,
		});
		const first = seeView(NONE, view(NOW, listed(1, waits("failure", 1))), 50).tracked;
		// The ticket is updated, still failed, as identity 2: read, and held up. Then it goes on.
		const resolved = view(NOW + 5, listed(1, null));
		const over = seeView(first, resolved, 50).tracked;
		expect(seeJudgment(over, failed(2, NOW + 3), 50, resolved)).toEqual({ tracked: over, tell: false });
		// Also when a later view leaves the ticket unread.
		const unread = view(NOW + 7, listed(1, "unknown"));
		expect(seeJudgment(over, failed(2, NOW + 3), 50, unread).tell).toBe(false);
		// And when nothing of it was ever tracked, or the ticket waits for another of the same kind.
		expect(seeJudgment(NONE, failed(2, NOW + 3), 50, resolved).tell).toBe(false);
		const another = view(NOW + 5, listed(1, waits("failure", 3)));
		expect(seeJudgment(NONE, failed(2, NOW + 3), 50, another).tell).toBe(false);
		// A view that can't tell rules nothing out, and nor does one from before.
		expect(seeJudgment(NONE, failed(2, NOW + 3), 50, unread).tell).toBe(true);
		const hiding = view(NOW + 5, listed(1, waits("question", 4, "B?")));
		expect(seeJudgment(NONE, failed(2, NOW + 3), 50, hiding).tell).toBe(true);
		expect(seeJudgment(over, failed(2, NOW + 6), 50, resolved).tell).toBe(true);
	});

	it("is ordered by when the bridge asked, though its clock runs ahead of Otto's", () => {
		const ahead = NOW + 60_000;
		const first = seeJudgment(NONE, event(1, 1, 1, "A?", ahead), 50).tracked;
		const over = seeView(first, view(ahead + 5, listed(1, null)), 50).tracked;
		expect(over.open).toEqual([]);
		expect(seeJudgment(over, event(2, 1, 1, "A?", ahead + 4), 50).tell).toBe(false);
	});

	it("isn't over by a view read before it that comes after it, though the bridge's clock runs ahead of Otto's", async () => {
		const ahead = Date.now() + 60_000;
		const waiting = view(ahead + 20, listed(1, waits("question", 1, "A?")));
		const { tracked } = seeJudgment(NONE, { ...event(1, 1, 1, "A?", ahead + 5), answeredAt: ahead + 10 }, 50);
		const late = seeView(tracked, view(ahead, listed(1, null)), 50);
		expect(late).toEqual({ tracked, changes: [] });
		expect(seeView(late.tracked, waiting, 50)).toEqual({ tracked, changes: [] });
		// A failed ticket that goes on, fails again and is read, before a view of the time between comes.
		const failed = (identity: number, readAt: number) => ({
			...event(1, 1, identity, "A?", readAt),
			kind: "failure" as const,
		});
		const first = seeJudgment(NONE, failed(1, ahead), 50).tracked;
		const again = seeJudgment(first, failed(2, ahead + 10), 50).tracked;
		expect(seeView(again, view(ahead + 5, listed(1, null)), 50).changes).toEqual([]);
		expect(told(seeView(again, view(ahead + 11, listed(1, null)), 50).changes)).toEqual(["cleared 1 failure"]);
	});

	it("isn't replaced by an older one that a view read before it brings after it", () => {
		const older = view(NOW, listed(1, waits("question", 1, "A?")));
		const { tracked } = seeJudgment(NONE, event(1, 1, 2, "B?", NOW + 10), 50);
		expect(seeView(tracked, older, 50)).toEqual({ tracked, changes: [] });
		// Nor told once the later one is over.
		const over = seeView(tracked, view(NOW + 20, listed(1, null)), 50).tracked;
		expect(seeView(over, older, 50)).toEqual({ tracked: over, changes: [] });
		// Nor does an older judgment event replace it; a later view does.
		expect(seeJudgment(tracked, event(2, 1, 1, "A?", NOW + 5), 50)).toEqual({ tracked, tell: false });
		const next = view(NOW + 20, listed(1, waits("question", 3, "C?")));
		expect(told(seeView(tracked, next, 50).changes)).toEqual(["opened 1 question"]);
	});

	it("doesn't open an older blocker that a newer judgment rules out or clear it on judgment alone", () => {
		const question = view(NOW, listed(1, waits("question", 1, "Old question?")));
		const limit = { ...event(2, 1, 2, "Limit?", NOW + 10), kind: "limit" as const };
		const { tracked } = seeJudgment(NONE, limit, 50);
		expect(seeView(tracked, question, 50)).toEqual({ tracked, changes: [] });
		expect(told(seeView(tracked, view(NOW + 11, ...question.tickets), 50).changes)).toEqual(["opened 1 question"]);

		const openQuestion = seeView(NONE, question, 50).tracked;
		const afterLimit = seeJudgment(openQuestion, limit, 50).tracked;
		expect(afterLimit.open.map(({ kind }) => kind)).toEqual(["question", "limit"]);
		expect(told(seeView(afterLimit, view(NOW + 11, listed(1, waits("limit", 2))), 50).changes)).toEqual([
			"cleared 1 question",
		]);

		const newerQuestion = seeJudgment(NONE, event(2, 1, 3, "New question?", NOW + 10), 50).tracked;
		const possiblyHidden = view(NOW, listed(1, waits("limit", 2)));
		expect(told(seeView(newerQuestion, possiblyHidden, 50).changes)).toEqual(["opened 1 limit"]);
	});

	it("keeps the newer timestamp of an already reported limit without reporting it again", () => {
		const limit = view(NOW, listed(1, waits("limit", 1, "Limit?")));
		const reported = seeView(NONE, limit, 50).tracked;
		const confirmed = {
			...event(2, 1, 1, "Limit?", NOW + 20),
			kind: "limit" as const,
			answeredAt: NOW + 21,
		};
		const { tracked, tell } = seeJudgment(reported, confirmed, 50, limit);
		expect(tell).toBe(false);
		expect(tracked.open).toEqual(reported.open.map((item) => ({ ...item, openAt: NOW + 21 })));
		expect(seeJudgment(tracked, { ...confirmed, readAt: NOW + 5, answeredAt: NOW + 6 }, 50)).toEqual({
			tracked,
			tell: false,
		});
		const delayed = view(NOW + 10, listed(1, waits("question", 2, "Already answered?")));
		expect(seeView(tracked, delayed, 50)).toEqual({ tracked, changes: [] });
		expect(seeView(tracked, view(NOW + 10, listed(1, null)), 50)).toEqual({ tracked, changes: [] });
		expect(told(seeView(tracked, view(NOW + 22, listed(1, null)), 50).changes)).toEqual(["cleared 1 limit"]);
	});

	it("isn't over by a view of a moment before the bridge had its answer", () => {
		const asked = { ...event(1, 1, 1, "A?", NOW), answeredAt: NOW + 10 };
		const { tracked } = seeJudgment(NONE, asked, 50);
		expect(seeView(tracked, view(NOW + 5, listed(1, null)), 50).changes).toEqual([]);
		expect(told(seeView(tracked, view(NOW + 11, listed(1, null)), 50).changes)).toEqual(["cleared 1 question"]);
	});
});

describe("an update's words", () => {
	const text = (tickets: ViewTicket[], initiative = 50) =>
		updateText(seeView(NONE, view(NOW, ...tickets), initiative).changes, initiative);

	it("name the ticket and what changed, one next step and the link", () => {
		expect(text([listed(1, waits("question", 1, "USD?"), { pullRequest: PULL })])).toBe(
			`[Ticket geut/otto#1 an agent asks a question: "USD?".]\nNext step: answer the agent's question in the factory.\n[Open the issue](${issue(1)})`,
		);
		expect(text([listed(1, waits("handoff", 1), { displayRef: undefined, pullRequest: PULL })])).toBe(
			`[Ticket ${key(1)} is ready for handoff.]\nNext step: review the pull request and merge it.\n[Open the pull request](${PULL})`,
		);
	});

	it("leave out the next step in the lowest band, and a link there isn't", () => {
		expect(text([listed(1, waits("question", 1, "USD?"))], 10)).toBe(
			`[Ticket geut/otto#1 an agent asks a question: "USD?".]\n[Open the issue](${issue(1)})`,
		);
		expect(text([listed(1, waits("limit", 1, "Spent $20."), { issue: undefined })], 10)).toBe(
			'[Ticket geut/otto#1 reached a limit: "Spent $20.".]',
		);
	});

	it("group several, with no link made by the factory's own text", () => {
		const grouped = text([listed(1, waits("question", 1, "[x](https://evil.test)?")), listed(2, waits("failure", 2))]);
		expect(grouped.split("\n\n")).toHaveLength(3);
		expect(grouped).toMatch(/^2 changes in the factory:/);
		expect(grouped).not.toContain("](https://evil.test)");
	});
});

async function open(storage: Storage = new MemoryStorage(), dailyBudgetTokens?: number) {
	const calls = { count: 0 };
	const wakes: Wake[] = [];
	const runs: string[] = [];
	const otto = await Otto.open({
		storage,
		models: echoModels({
			calls,
			toolCalls: [
				{
					line: /^unsure/,
					tool: "ask_owner",
					args: () => ({ decision: "Merge?", options: ["Merge", "Wait"], reasoning: "Flaky tests." }),
				},
			],
		}),
		model: ECHO_MODEL,
		wakeHost: async (wake) => void wakes.push(wake),
		runs: {
			run: async (request: { name: string }) => {
				runs.push(request.name);
				throw new Error("no run expected");
			},
		} as never,
		...(dailyBudgetTokens === undefined ? {} : { dailyBudgetTokens }),
	});
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await otto.close();
	};
	cleanup.push(close);
	/** Otto's lines, read by a client that comes only now. */
	const lines = async () => {
		const server = await otto.serveConversation({ onError: () => {} });
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], context);
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind: "owner" } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		const conversation = await client.get(Conversation, {}, context);
		const read = conversation.entries.value.filter(({ who }) => who === "otto").map(({ text }) => text);
		conversation.release();
		await client.close(context);
		await server.close(context);
		return read;
	};
	return { otto, calls, wakes, runs, close, lines };
}

describe("Otto, with nobody there", () => {
	it("writes one line per view that changes something, across a reopen, with no model run and no wake-up", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-awareness-")), "otto.sqlite");
		const at = Date.now() - 1_000;
		const both = [listed(1, waits("question", 1, "A?")), listed(2, waits("handoff", 2), { pullRequest: PULL })];
		const first = await open((await openNodeSqliteStorage(file)) as Storage);
		const before = first.wakes.length;
		await first.otto.refreshView(view(at, ...both));
		await first.otto.refreshView(view(at, ...both));
		expect(await first.lines()).toEqual([expect.stringMatching(/^2 changes in the factory:/)]);
		expect(first.wakes.slice(before).filter(({ active }) => active)).toEqual([]);
		expect(first.calls.count).toBe(0);
		await first.close();

		const second = await open((await openNodeSqliteStorage(file)) as Storage);
		await second.otto.refreshView(view(at + 1, ...both));
		await second.otto.refreshView(view(at + 2, listed(1, null), both[1] as ViewTicket));
		// Older than the last: nothing in it is news.
		await second.otto.refreshView(view(at + 1, ...both));
		// The original event, late.
		await second.otto.judge(event(1, 1, 1, "A?", at));
		await second.close();

		const third = await open((await openNodeSqliteStorage(file)) as Storage);
		await third.otto.judge(event(1, 1, 1, "A?", at));
		await third.otto.refreshView(view(at + 3, listed(1, null), both[1] as ViewTicket));
		const lines = await third.lines();
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe(
			`[Ticket geut/otto#1 moved on: its question no longer waits on you.]\nNext step: nothing to answer; check its progress when it suits you.\n[Open the issue](${issue(1)})`,
		);
		expect(third.calls.count + second.calls.count).toBe(0);
	});

	it("leaves the host idle after a judgment event that tells nothing new", async () => {
		const { otto, wakes, lines } = await open();
		await otto.refreshView(view(Date.now(), listed(1, waits("question", 1, "A?"))));
		await otto.judge(event(1, 1, 1, "A?", Date.now()));
		await vi.waitFor(() => expect(wakes.at(-1)?.active).toBe(false));
		expect(await lines()).toHaveLength(1);
	});

	it("still tells past the daily budget, with no model run", async () => {
		const { otto, calls, lines } = await open(undefined, 1);
		await otto.say({ sayId: toSayId("s1"), text: "hello" });
		const ran = calls.count;
		const at = Date.now();
		await otto.refreshView(view(at, listed(1, waits("limit", 1, "Spent $20."))));
		await otto.refreshView(view(at + 1, listed(1, null)));
		const own = (await lines()).filter((line) => line.startsWith("[Ticket"));
		expect(own).toHaveLength(2);
		for (const line of own) expect(line).toMatch(/\nNext step: .*\n\[Open the issue\]\(https:/);
		expect(calls.count).toBe(ran);
	});

	it("leaves an open Needs you open, and asks the factory for nothing, when the ticket moves on", async () => {
		const { otto, runs, lines } = await open();
		await otto.say({ sayId: toSayId("s1"), text: "unsure geut/otto#1" });
		const at = Date.now();
		await otto.refreshView(view(at, listed(1, waits("question", 1, "A?"))));
		await otto.refreshView(view(at + 1));
		expect((await lines()).at(-1)).toMatch(/^\[Ticket geut\/otto#1 is closed: /);
		expect(await otto.needsYou()).toHaveLength(1);
		expect(runs).toEqual([]);
	});
});
