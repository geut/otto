// Factory activity: the kept Factory view in groups, whether it is live, and the contract a client holds it by.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, type EntryRecord, Harness, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AWARENESS_ENTRY,
	Awareness,
	type AwarenessEntryData,
	type AwarenessValue,
	MAX_OPEN_ITEMS,
	type TrackedItem,
	toldKeyOf,
} from "../src/awareness.ts";
import { Conversation, type OttoPrincipal } from "../src/conversation.ts";
import { type Activity, FactoryActivity } from "../src/factory-activity.ts";
import { activityOf } from "../src/factory-groups.ts";
import { type LivenessInputs, livenessOf } from "../src/factory-liveness.ts";
import { Otto } from "../src/otto.ts";
import type { AgentBrief, FactoryView, JudgmentEvent, TicketData, ViewTicket } from "../src/protocol.ts";
import { ECHO_MODEL, type EchoModelOptions, echoModels } from "../src/testing.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 18, 10);
const key = (n: number) => `geut-otto-${n}-0badc0de`;
const id = (n: number) => String(n).padStart(64, "0");
const ticket = (n: number, status: string, fields: Partial<ViewTicket> = {}): ViewTicket => ({
	key: key(n),
	displayRef: `geut/otto#${n}`,
	title: `Ticket ${n}`,
	stage: "work",
	status,
	statusReason: null,
	needsUser: false,
	progress: { done: 1, total: 3, current: "02/03 Wire it" },
	updatedAt: "2026-12-18T09:00:00.000Z",
	issue: `https://github.com/geut/otto/issues/${n}`,
	waiting: null,
	...fields,
});
const question = (n: number, text = "USD or tokens?", identity = n) =>
	ticket(n, "waiting_for_user", { waiting: { kind: "question", identity: id(identity), question: text } });
const agent = (n: number, task: string | null): AgentBrief => ({
	runId: `run-${n}`,
	ticket: key(n),
	stage: "work",
	task,
	model: "anthropic/claude-opus-5-5",
	startedAt: null,
});
const judgment = (n: number, text: string, readAt: number): JudgmentEvent => {
	const { waiting: _waiting, issue, ...brief } = question(n, text);
	const data: TicketData = {
		ticket: brief,
		attention: [{ kind: "agent_question", status: "open", question: text }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	};
	return {
		revision: n,
		ticket: key(n),
		kind: "question",
		identity: id(n),
		data,
		readAt,
		...(issue === undefined ? {} : { issue }),
	};
};
const headline = (n: number, text: string) => `[Ticket geut/otto#${n} an agent asks a question: "${text}".]`;
const tracked = (n: number, text: string, fields: Partial<TrackedItem> = {}): TrackedItem => ({
	ticket: key(n),
	name: `geut/otto#${n}`,
	kind: "question",
	identity: id(n),
	asked: true,
	headline: headline(n, text),
	openAt: NOW,
	reported: true,
	toldAs: headline(n, text),
	...fields,
});

const viewed = (
	tickets: ViewTicket[],
	open: TrackedItem[] = [],
	agents: AgentBrief[] = [],
	details: Array<{ at: number; data: TicketData }> = [],
	posts: Record<string, string> = {},
) => {
	const { view } = activityOf(
		{ view: { at: NOW, receivedAt: NOW, data: { readAt: NOW, tickets, agents } }, tickets: details },
		{ open },
		{ linked: true, since: NOW },
		posts,
	);
	if (view === null) throw new Error("no view");
	return view;
};
const refs = (view: NonNullable<Activity["view"]>) => {
	const { decisions, running, queued, paused, readyForHandoff, other } = view;
	return Object.fromEntries(
		Object.entries({ decisions, running, queued, paused, readyForHandoff, other }).map(([name, tickets]) => [
			name,
			tickets.map(({ ref }) => Number(ref.split("#")[1])),
		]),
	);
};

describe("activityOf", () => {
	it("groups every open ticket once, those waiting on a decision apart", () => {
		const handoff = { kind: "handoff" as const, identity: id(6), question: null };
		const view = viewed([
			ticket(1, "paused"),
			ticket(2, "queued"),
			question(3),
			ticket(4, "active"),
			ticket(5, "resuming"),
			ticket(6, "ready_for_handoff", { waiting: handoff }),
			ticket(7, "ready_for_handoff", { waiting: { ...handoff, identity: id(7), question: "Approve?" } }),
			ticket(8, "constructor"),
			question(9),
		]);
		expect(refs(view)).toEqual({
			decisions: [3, 7, 9],
			running: [4, 5],
			queued: [2],
			paused: [1],
			readyForHandoff: [6],
			other: [8],
		});
	});

	it("gives a ticket's current task as its running agent's, else its progress step, and only the fields named", () => {
		const extra = { sessionFile: "/home/owner/session.jsonl", token: "fct_x" } as Partial<ViewTicket>;
		const view = viewed(
			[ticket(1, "active", extra), ticket(2, "active"), ticket(3, "active", { displayRef: undefined as never })],
			[],
			[agent(1, "01-task-api"), agent(2, null)],
		);
		expect(view.running[0]).toEqual({
			key: key(1),
			ref: "geut/otto#1",
			title: "Ticket 1",
			stage: "work",
			status: "active",
			statusReason: null,
			task: "01-task-api",
			progress: { done: 1, total: 3 },
			issue: "https://github.com/geut/otto/issues/1",
			sinceView: false,
		});
		expect(view.running[1]?.task).toBe("02/03 Wire it");
		expect(view.running[2]?.ref).toBe(key(3));
	});

	it.each([
		"/home/owner/factory/tasks/01-task.md",
		"/srv/my tasks/01",
		"C:\\factory\\01-task.md",
		"~/factory/01-task.md",
		"file:///srv/01-task.md",
		"./tasks/01-task.md",
		"../tasks/my task",
		".factory/tickets/my task",
		"tasks/01-task.md",
		"tasks/my first task.md",
		"tasks/my first task",
		"tasks/my first task/",
		"my tasks/first",
		"my tasks/first task/",
		"my tasks/first/",
		"work in progress/first/",
		"my tasks/",
		"tasks\\my first task\\",
		"tasks\\01-task.md",
		"Run ./tasks/01-task.md",
	])("never gives a task that is a path: %s", (path) => {
		const step = (n: number, current: string) => ticket(n, "active", { progress: { done: 1, total: 3, current } });
		const steps = [path, `02/03 ${path}`, `02 ${path}`, `2/3: ${path}`].map((current, i) => step(i + 2, current));
		const view = viewed([ticket(1, "active"), ...steps], [], [agent(1, path), agent(2, path)]);
		expect(view.running.map(({ task }) => task)).toEqual(["02/03 Wire it", null, null, null, null]);
	});

	it.each([
		"02/03",
		"02/03 Wire the dashboard",
		"2 / 3: Wire the dashboard",
		"02 What's running",
		"Wire the dashboard, then 01-task.md",
	])("keeps an ordinary progress step as the task: %s", (current) => {
		const view = viewed([ticket(1, "active", { progress: { done: 1, total: 3, current } })]);
		expect(view.running[0]?.task).toBe(current);
	});

	it("says whether Otto reported a decision, with the headline of its line though the item went on since", () => {
		const failure = (n: number) =>
			ticket(n, "failed", { waiting: { kind: "failure", identity: id(n), question: null }, statusReason: "Timed out" });
		const told = '[Ticket geut/otto#1 failed (status failed): "Out of memory".]';
		const now = (n: number) => `[Ticket geut/otto#${n} failed (status failed): "Timed out".]`;
		const view = viewed(
			[failure(1), failure(2), failure(3)],
			[
				tracked(1, "", { kind: "failure", asked: false, headline: now(1), toldAs: told }),
				tracked(2, "", { kind: "failure", asked: false, headline: now(2), reported: false }),
			],
		);
		expect(view.decisions.map(({ decision }) => decision)).toEqual([
			{ kind: "failure", id: null, question: null, headline: told, reported: true, line: null },
			{ kind: "failure", id: null, question: null, headline: now(2), reported: false, line: null },
			{ kind: "failure", id: null, question: null, headline: now(3), reported: false, line: null },
		]);
	});

	it("says it can't tell what an unread ticket waits for, and leads to no line of an earlier decision", () => {
		const unread = (n: number) => ticket(n, "waiting_for_user", { needsUser: true, waiting: "unknown" });
		const before = tracked(2, "Which key?", { toldBy: "judgment:2" });
		const view = viewed([unread(1), unread(2)], [before], [], [], { "judgment:2": "7" });
		const nothing = { kind: "unknown", id: null, question: null, headline: null, reported: false, line: null };
		expect(view.decisions.map(({ decision }) => decision)).toEqual([nothing, nothing]);
	});

	it("puts a decision opened after the view first, in its ticket's place, with what Otto knows of it", () => {
		const later = { openAt: NOW + 1 };
		const { data } = judgment(1, "Which key?", NOW + 1);
		const view = viewed(
			[question(3), ticket(1, "active"), ticket(4, "active")],
			// Ticket 4's kept details are of another read: its question isn't theirs. Ticket 5 has none, and isn't in the view.
			[tracked(1, "Which key?", later), tracked(4, "Which one?", later), tracked(5, "Which port?", later)],
			[],
			[
				{ at: NOW, data },
				{ at: NOW, data: judgment(4, "An older one?", NOW).data },
			],
		);
		expect(refs(view)).toMatchObject({ decisions: [1, 4, 5, 3], running: [] });
		expect(view.decisions.map(({ decision, sinceView }) => [decision.question, sinceView])).toEqual([
			["Which key?", true],
			[null, true],
			[null, true],
			["USD or tokens?", false],
		]);
		expect(view.decisions[0]).toMatchObject({ title: "Ticket 1", status: "waiting_for_user" });
		expect(view.decisions[2]).toMatchObject({ key: key(5), title: null, stage: null, status: null, progress: null });
		expect(view.decisions[2]?.decision.headline).toBe(headline(5, "Which port?"));
	});
});

it("tells an update kept before it said its view's time by its own entry", () => {
	const update = (data: AwarenessEntryData) => ({ id: "9", kind: AWARENESS_ENTRY, data }) as unknown as EntryRecord;
	expect(toldKeyOf(update({ text: "" }))).toBe("entry:9");
	expect(toldKeyOf(update({ text: "", readAt: NOW }))).toBe(`update:${NOW}`);
});

describe("livenessOf", () => {
	const at = NOW - 2 * MINUTE;
	const live: LivenessInputs = {
		link: { linked: true, since: NOW - 60 * MINUTE },
		viewFailed: false,
		view: { at, receivedAt: at },
	};

	it.each<[string, Partial<LivenessInputs>]>([
		["no_bridge", { link: { linked: false } }],
		["factory_unreachable", { link: { linked: true } }],
		["no_view_since", { link: { linked: true, since: NOW - MINUTE } }],
		["read_failed", { viewFailed: true }],
		["too_old", { view: { at, receivedAt: at, everyMs: MINUTE - 1 } }],
	])("is only the last known, as of its time: %s", (why, change) => {
		expect(livenessOf(live, NOW)).toEqual({ state: "live", at });
		expect(livenessOf({ ...live, ...change }, NOW)).toEqual({ state: "last_known", at, why });
	});

	it("is out of date past twice five minutes when the view doesn't say how often one comes", () => {
		expect(livenessOf(live, at + 10 * MINUTE).state).toBe("live");
		expect(livenessOf(live, at + 10 * MINUTE + 1)).toMatchObject({ why: "too_old" });
	});

	it.each<[string, Partial<LivenessInputs>]>([
		["no_bridge", { link: { linked: false } }],
		["factory_unreachable", { link: { linked: true } }],
		["read_failed", { viewFailed: true }],
		["none_yet", {}],
	])("is no data with no view: %s", (why, change) => {
		expect(livenessOf({ ...live, view: null, ...change }, NOW)).toEqual({ state: "no_data", why });
	});
});

describe("FactoryActivity over Chord", () => {
	/** Otto serving its host, and a client linked to it as `kind` that holds `FactoryActivity`. */
	async function holding(
		kind: "owner" | "bridge" = "owner",
		storage: Storage = new MemoryStorage(),
		model: EchoModelOptions = {},
	) {
		const errors: unknown[] = [];
		const wakes: unknown[] = [];
		const calls = { count: 0 };
		const otto = await Otto.open({
			storage,
			models: echoModels({ calls, ...model }),
			model: ECHO_MODEL,
			wakeHost: async (wake) => void wakes.push(wake),
		});
		cleanup.push(() => otto.close());
		const server = await otto.serveConversation({ onError: (error) => errors.push(error) });
		cleanup.push(() => server.close(context));
		const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: (error) => errors.push(error) });
		await client.load([], context);
		cleanup.push(() => client.close(context));
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		const held = await client.get(FactoryActivity, {}, context);
		cleanup.push(async () => held.release());
		const opened = wakes.length;
		let readAt = Date.now() - MINUTE;
		return {
			otto,
			client,
			errors,
			calls,
			wakes: () => wakes.slice(opened),
			now: () => held.activity.value,
			liveness: () => livenessOf(held.activity.value, Date.now()).state,
			see: (...tickets: ViewTicket[]) => {
				readAt += 1;
				const view: FactoryView = { readAt, everyMs: 5 * MINUTE, tickets, agents: [] };
				return otto.refreshView(view);
			},
		};
	}

	it.each(["owner", "bridge"] as const)("serves no view, then an empty one, to the %s", async (kind) => {
		const { otto, now, see, liveness } = await holding(kind);
		expect(now()).toEqual({ link: { linked: false }, viewFailed: false, view: null });
		otto.setFactoryReachable(true);
		await see();
		await vi.waitFor(() => expect(liveness()).toBe("live"));
		expect(now().view).toMatchObject({ everyMs: 5 * MINUTE, decisions: [], running: [], queued: [], paused: [] });
	});

	it("follows tickets between groups and decisions away, with no model call and nothing waking the host", async () => {
		const { otto, now, see, calls, wakes, errors } = await holding();
		otto.setFactoryReachable(true);
		const seen = () => {
			const { view } = now();
			return view === null ? null : refs(view);
		};
		await see(question(1), question(2, "Which key?"), ticket(3, "active"), ticket(4, "queued"), ticket(5, "paused"));
		await vi.waitFor(() => expect(seen()).toMatchObject({ decisions: [1, 2], running: [3], queued: [4], paused: [5] }));
		await see(ticket(1, "active"), question(2, "Which key?"), ticket(3, "paused"), ticket(4, "active"));
		await vi.waitFor(() => expect(seen()).toMatchObject({ decisions: [2], running: [1, 4], queued: [], paused: [3] }));
		expect(calls.count).toBe(0);
		expect(wakes()).toEqual([]);
		expect(errors).toEqual([]);
	});

	it("gives a reported decision the headline that Otto's line in the Conversation starts with", async () => {
		const { otto, client, now, see } = await holding();
		otto.setFactoryReachable(true);
		const conversation = await client.get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		await see(question(1), ticket(2, "active"));
		await otto.judge(judgment(2, "Which key?", Date.now()));
		await vi.waitFor(() => expect(now().view?.decisions).toHaveLength(2));
		await vi.waitFor(() => {
			const lines = conversation.entries.value;
			for (const { decision } of now().view?.decisions ?? []) {
				expect(decision.reported).toBe(true);
				const own = lines.filter(({ text }) => text.startsWith(`${decision.headline}\n`));
				expect(own.map(({ id }) => id)).toEqual([decision.line]);
			}
		});
		expect(now().view?.decisions[0]).toMatchObject({
			ref: "geut/otto#2",
			sinceView: true,
			decision: { kind: "question", question: "Which key?" },
		});
	});

	it("doesn't lead to an earlier decision's line that asked the same, while the new one's post is still to come", async () => {
		// Slow enough to look while Otto still writes.
		const { otto, client, now, see } = await holding("owner", new MemoryStorage(), { tokensPerSecond: 200 });
		const conversation = await client.get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		const about = () => conversation.entries.value.filter(({ text }) => text.startsWith(headline(1, "Which key?")));
		const decided = () => now().view?.decisions[0]?.decision;
		await see(question(1, "Which key?"));
		await vi.waitFor(() => expect(decided()?.line).toBe(about()[0]?.id));
		expect(about()).toHaveLength(1);
		expect(decided()?.id).toBe(id(1));
		await otto.judge({ ...judgment(1, "Which key?", Date.now()), identity: id(11) });
		await vi.waitFor(() => expect(conversation.answering.value).toBe(true));
		await vi.waitFor(() => expect(decided()?.line).toBeNull());
		expect(decided()).toMatchObject({
			id: id(11),
			question: "Which key?",
			headline: headline(1, "Which key?"),
			reported: true,
		});
		expect(conversation.answering.value).toBe(true);
		expect(about()).toHaveLength(1);
		await vi.waitFor(() => expect(about()).toHaveLength(2), 20_000);
		await vi.waitFor(() => expect(decided()?.line).toBe(about()[1]?.id));
	}, 30_000);

	it("leads to no line for a decision left unread, while an earlier one's is still in the Conversation", async () => {
		const { client, now, see } = await holding();
		const conversation = await client.get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		const decided = () => now().view?.decisions[0]?.decision;
		await see(question(1, "Which key?"));
		await vi.waitFor(() => expect(decided()?.line).toBe(conversation.entries.value.at(-1)?.id));
		// Resolved and replaced between two reads, and past the details the bridge reads: nothing says so.
		await see(ticket(1, "waiting_for_user", { needsUser: true, waiting: "unknown" }));
		await vi.waitFor(() => expect(decided()).toMatchObject({ kind: "unknown", reported: false, line: null }));
		expect(conversation.entries.value.at(-1)?.text).toContain(headline(1, "Which key?"));
		// Read again as the one Otto told of, its line is the one to go to.
		await see(question(1, "Which key?"));
		await vi.waitFor(() => expect(decided()?.line).toBe(conversation.entries.value.at(-1)?.id));
	});

	const failure = (n: number, statusReason: string, identity = n) =>
		ticket(n, "failed", { waiting: { kind: "failure", identity: id(identity), question: null }, statusReason });

	it("still says a decision was reported once it is past what Otto tracks", async () => {
		const { otto, client, now, see } = await holding();
		const conversation = await client.get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		const many = Array.from({ length: MAX_OPEN_ITEMS + 5 }, (_, i) => failure(i + 1, `Reason ${i + 1}`));
		for (let round = 0; round < 2; round++) await see(...many);
		// A judgment event lets another one go.
		await otto.judge(judgment(500, "Which key?", Date.now()));
		await vi.waitFor(() => expect(now().view?.decisions).toHaveLength(many.length + 1));
		await vi.waitFor(() => expect(conversation.entries.value.length).toBeGreaterThan(1));
		const lines = conversation.entries.value.flatMap(({ text }) => text.split("\n"));
		for (const { ref, decision } of now().view?.decisions ?? []) {
			expect([ref, decision.reported]).toEqual([ref, true]);
			expect(lines).toContain(decision.headline);
		}
	});

	/** Otto on a stored session that saw `views`, one after another, then `change`d as an older version kept it. */
	async function upgraded(views: ViewTicket[][], change: (doc: AwarenessValue) => void) {
		const dir = mkdtempSync(join(tmpdir(), "otto-activity-"));
		cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
		const stored = async () => (await openNodeSqliteStorage(join(dir, "otto.db"))) as Storage;
		const otto = await Otto.open({
			storage: await stored(),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
		});
		const readAt = Date.now() - 2 * MINUTE;
		for (const [i, tickets] of views.entries()) await otto.refreshView({ readAt: readAt + i, tickets, agents: [] });
		await otto.close();
		const harness = await Harness.open(
			await stored(),
			{ models: echoModels(), registry: createRegistry(), env: undefined as never },
			context,
		);
		const root = await harness.root(context, { agent: { model: ECHO_MODEL } });
		await root.commit(async (tx) => {
			const doc = (await tx.doc(Awareness)) as AwarenessValue;
			doc.open = doc.open.map(({ toldAs: _toldAs, toldBy: _toldBy, ...item }) => item);
			delete doc.evicted;
			change(doc);
		}, context);
		await harness.close(context);
		return holding("owner", await stored());
	}
	const failed = (n: number, reason: string) => `[Ticket geut/otto#${n} failed (status failed): "${reason}".]`;
	const told = ({ view }: Activity) => view?.decisions.map(({ decision }) => [decision.reported, decision.headline]);

	it("finds the line that told of an item kept before the headline it was told with was", async () => {
		const { now } = await upgraded(
			[
				[failure(1, "Out of memory"), failure(2, "See [a](b)"), failure(3, "Lost")],
				[failure(1, "Timed out", 11), failure(2, "See [a](b)"), failure(3, "Lost"), failure(4, "Alone")],
				[failure(1, "Timed out", 11), failure(2, "See [a](b)"), failure(3, "Lost"), failure(4, "Moved on", 14)],
			],
			// No line tells of ticket 3 waiting for this.
			(doc) => {
				doc.open = doc.open.map((item) => (item.ticket === key(3) ? { ...item, kind: "limit" } : item));
			},
		);
		await vi.waitFor(() =>
			expect(told(now())).toEqual([
				[true, failed(1, "Out of memory")],
				[true, failed(2, "See [a](b)")],
				[true, null],
				[true, failed(4, "Alone")],
			]),
		);
		// Their lines too, found with the headlines.
		await vi.waitFor(() =>
			expect(now().view?.decisions.map(({ decision }) => decision.line !== null)).toEqual([true, true, false, true]),
		);
	});

	it("finds the line that told of such an item under another ref of its ticket", async () => {
		const { displayRef: _displayRef, ...unnamed } = failure(2, "Timed out", 12);
		const moved = "https://github.com/geut/new/issues/1";
		const shared = "https://github.com/geut/otto/issues/60";
		const { now } = await upgraded(
			[
				[
					failure(1, "Out of memory"),
					failure(2, "Lost"),
					// Told under a ref its key wasn't made of: its issue tells it.
					{ ...failure(3, "Stuck"), displayRef: "geut/first#3" },
					{ ...failure(4, "Broken"), displayRef: "geut/first#4" },
					{ ...failure(6, "Jammed"), displayRef: "geut/first#6", issue: shared },
				],
				[
					{ ...failure(1, "Timed out", 11), displayRef: "geut/new#1", issue: moved },
					unnamed,
					{ ...failure(3, "Timed out", 13), displayRef: "geut/new#3" },
					// Ticket 4's old ref is ticket 5's now, which waits for the same: the issue tells whose line it is. Ticket 6's
					// is ticket 7's now, and both have one issue: nothing tells.
					{ ...failure(4, "Timed out", 14), displayRef: "geut/new#4" },
					{ ...failure(5, "Halted"), displayRef: "geut/first#4" },
					{ ...failure(6, "Timed out", 16), displayRef: "geut/new#6", issue: shared },
					ticket(7, "active", { displayRef: "geut/first#6", issue: shared }),
				],
			],
			() => {},
		);
		await vi.waitFor(() =>
			expect(told(now())).toEqual([
				[true, failed(1, "Out of memory")],
				[true, failed(2, "Lost")],
				[true, '[Ticket geut/first#3 failed (status failed): "Stuck".]'],
				[true, '[Ticket geut/first#4 failed (status failed): "Broken".]'],
				[true, '[Ticket geut/first#4 failed (status failed): "Halted".]'],
				[true, null],
			]),
		);
	});

	it.each([
		["with its key made of its ref", (n: number) => `geut/otto#${n}`],
		["with a ref its key wasn't made of", (n: number) => `geut/first#${n}`],
	])("doesn't take another ticket's line for one that shared its issue then, %s", async (_what, ref) => {
		const shared = "https://github.com/geut/otto/issues/60";
		const of = (n: number, reason: string, identity = n, issue = shared) => ({
			...failure(n, reason, identity),
			displayRef: ref(n),
			issue,
		});
		const { now } = await upgraded(
			[
				[of(1, "Lost")],
				// Told later, with the issue that only ticket 1 has by the upgrade. Ticket 3 is closed by then.
				[of(1, "Lost"), of(2, "Stuck"), of(3, "Broken")],
				[of(1, "Timed out", 11), of(2, "Timed out", 12, "https://github.com/geut/otto/issues/61")],
			],
			() => {},
		);
		const line = (n: number, reason: string) => `[Ticket ${ref(n)} failed (status failed): "${reason}".]`;
		await vi.waitFor(() =>
			expect(told(now())).toEqual([
				[true, line(1, "Lost")],
				[true, line(2, "Stuck")],
			]),
		);
	});

	it("finds in the Conversation that it told of a decision an older version let go, and keeps that", async () => {
		const renamed = { ...failure(2, "Lost"), displayRef: "geut/new#2" };
		const seen = [failure(1, "Out of memory"), renamed, question(3), question(4, "Which key?"), failure(5, "Kept")];
		const letGo = [1, 2, 3, 4].map(key);
		const { now, see } = await upgraded(
			[[failure(1, "Out of memory"), failure(2, "Lost"), question(3), failure(5, "Kept")], seen],
			(doc) => {
				const gone = doc.open.filter((item) => letGo.includes(item.ticket));
				// All the older version kept of them. Another question than the one told is ticket 4's: Otto didn't tell of it.
				doc.open = doc.open.filter((item) => !gone.includes(item));
				doc.settled = [...gone.map(({ identity }) => ({ identity, at: NOW })), { identity: id(44), at: NOW }];
			},
		);
		const expected = [
			[true, failed(1, "Out of memory")],
			[true, failed(2, "Lost")],
			[true, headline(3, "USD or tokens?")],
			[true, headline(4, "Which key?")],
			[true, failed(5, "Kept")],
		];
		await vi.waitFor(() => expect(told(now())).toEqual(expected));
		await see(...seen.slice(0, 3), question(4, "Which port?", 44), failure(5, "Kept"));
		await vi.waitFor(() =>
			expect(told(now())).toEqual([
				...expected.slice(0, 3),
				[false, headline(4, "Which port?")],
				[true, failed(5, "Kept")],
			]),
		);
	});

	it("follows what decides whether it is live: a failed read, a lost factory, a lost bridge, and back", async () => {
		const { otto, now, see, liveness } = await holding();
		const why = () => {
			const state = livenessOf(now(), Date.now());
			return "why" in state ? state.why : state.state;
		};
		otto.setFactoryReachable(true);
		await see(question(1));
		await vi.waitFor(() => expect(liveness()).toBe("live"));
		await otto.viewFailed();
		await vi.waitFor(() => expect(why()).toBe("read_failed"));
		await see(question(1));
		await vi.waitFor(() => expect(why()).toBe("live"));
		otto.setFactoryReachable(false, { linked: true });
		await vi.waitFor(() => expect(why()).toBe("factory_unreachable"));
		otto.setFactoryReachable(false);
		await vi.waitFor(() => expect(why()).toBe("no_bridge"));
		// The last view stays, with its decision.
		expect(now().view?.decisions).toHaveLength(1);
		const since = Date.now() + 1;
		otto.setFactoryReachable(true, { since });
		await vi.waitFor(() => expect(why()).toBe("no_view_since"));
		await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(since));
		await see(question(1));
		await vi.waitFor(() => expect(why()).toBe("live"));
		// Reachable without a break, but since another time (the host took another socket): that reaches the holder too.
		otto.setFactoryReachable(true, { since: Date.now() + MINUTE });
		await vi.waitFor(() => expect(why()).toBe("no_view_since"));
	});
});
