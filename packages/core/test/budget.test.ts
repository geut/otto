import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	type EntryRecord,
	Harness,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
	type Storage,
	type Wake,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BUDGET_NOTICE_ENTRY,
	budgetCommand,
	nextUtcMidnight,
	ownerCommandOf,
	parseDailyBudget,
	totalTokens,
} from "../src/budget.ts";
import { HELD_JUDGMENT_ENTRY, JUDGMENT_ENTRY } from "../src/judgment.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { type JudgmentEvent, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const open: Otto[] = [];
afterEach(async () => {
	for (const otto of open.splice(0)) await otto.close();
});

const DAY = 24 * 60 * 60_000;
/** 2026-12-18T10:00:00Z */
const MORNING = Date.UTC(2026, 11, 18, 10);

async function openOtto(options: Partial<OttoOptions> = {}) {
	const wakes: Wake[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(),
		model: ECHO_MODEL,
		wakeHost: async (wake) => void wakes.push(wake),
		...options,
	});
	open.push(otto);
	return { otto, wakes };
}

const sqliteFile = () => join(mkdtempSync(join(tmpdir(), "otto-budget-")), "otto.sqlite");

/** The Session's total tokens as pi-durable recorded them, read by a Harness of its own on the closed Otto's file. */
async function recordedTokens(file: string): Promise<number> {
	const harness = await Harness.open(
		(await openNodeSqliteStorage(file)) as Storage,
		{ models: echoModels(), registry: createRegistry() },
		BACKGROUND_CONTEXT,
	);
	try {
		return totalTokens(await harness.usage(BACKGROUND_CONTEXT));
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

/** Every entry of the root Conversation, read by a Harness of its own on the closed Otto's file. */
async function recordedEntries(file: string): Promise<EntryRecord[]> {
	const harness = await Harness.open(
		(await openNodeSqliteStorage(file)) as Storage,
		{ models: echoModels(), registry: createRegistry() },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		if (root === undefined) return [];
		const page = await root.entries({ order: "ascending" }, 1_000, undefined, BACKGROUND_CONTEXT);
		return [...page.items];
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

const KEY = "geut-otto-9-0badc0de";
const judgment = (revision: number): JudgmentEvent => ({
	revision,
	ticket: KEY,
	kind: "question",
	identity: revision.toString(16).padStart(64, "0"),
	data: {
		ticket: {
			key: KEY,
			displayRef: "geut/otto#9",
			title: "A daily token budget",
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 1, total: 3, current: "02/03 Stop at the budget" },
			updatedAt: "2026-12-18T09:30:00.000Z",
		},
		attention: [{ kind: "agent_question", status: "open", question: "USD or tokens?" }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
	readAt: Date.now(),
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const say = async (otto: Otto, sayId: string, text: string) => {
	const outcome = await otto.say({ sayId: toSayId(sayId), text });
	if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
	return outcome.text;
};

/** Today's spend in a `/budget` reply. */
const spentIn = (reply: string) => {
	const match = /has spent ([\d,]+) tokens? of/.exec(reply);
	if (match?.[1] === undefined) throw new Error(`no spend in ${JSON.stringify(reply)}`);
	return Number(match[1].replaceAll(",", ""));
};

describe("Otto's daily budget", () => {
	it("shows today's spend, the default budget and the UTC day, without the model", async () => {
		const calls = { count: 0 };
		const { otto, wakes } = await openOtto({ models: echoModels({ calls }), now: () => MORNING });
		wakes.length = 0;
		expect(await say(otto, "b1", "/budget")).toBe(
			"Today (2026-12-18, UTC) Otto has spent 0 tokens of its daily budget of 2,000,000 tokens.",
		);
		expect(calls.count).toBe(0);
		// Nothing runs: an idle Otto stays idle.
		expect(wakes.some((wake) => wake.active)).toBe(false);
		expect(otto.wake()).toEqual({ active: false });
	});

	it("shows the host's default budget when the owner set none", async () => {
		const { otto } = await openOtto({ dailyBudgetTokens: 1_234 });
		expect(await say(otto, "b1", "/budget")).toMatch(/of its daily budget of 1,234 tokens\.$/);
	});

	it("counts today's spend from pi-durable's usage records", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const first = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => MORNING,
		});
		const before = spentIn(await say(first, "b1", "/budget"));
		await say(first, "s1", "hello there");
		await say(first, "s2", "and a second, longer line for Otto to answer");
		const after = spentIn(await say(first, "b2", "/budget"));
		expect(calls.count).toBe(2);
		await first.close();

		expect(before).toBe(0);
		const recorded = await recordedTokens(file);
		expect(recorded).toBeGreaterThan(0);
		expect(after).toBe(recorded);
	});

	it("sets the budget with /budget <n>, and keeps it over a restart", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const first = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => MORNING,
		});
		expect(await say(first, "b1", "/budget 50000")).toBe(
			"Daily budget set to 50,000 tokens. Today (2026-12-18, UTC) Otto has spent 0 tokens of its daily budget of " +
				"50,000 tokens.",
		);
		expect(await say(first, "b2", "/budget")).toMatch(/of its daily budget of 50,000 tokens\.$/);
		await first.close();

		// The owner's setting outlives the host's default.
		const { otto } = await openOtto({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			dailyBudgetTokens: 3_000_000,
			now: () => MORNING,
		});
		expect(await say(otto, "b3", "/budget")).toMatch(/of its daily budget of 50,000 tokens\.$/);
		// The same say again finds the reply it got then.
		expect(await say(otto, "b1", "/budget 50000")).toMatch(/^Daily budget set to 50,000 tokens\./);
		expect(calls.count).toBe(0);
	});

	it("answers a malformed /budget with its usage, and leaves the budget as it was", async () => {
		const { otto } = await openOtto();
		await say(otto, "b0", "/budget 70000");
		for (const [i, argument] of ["0", "-5", "abc", "1.5", "50k", "1e5", "99999999999999999999"].entries()) {
			const reply = await say(otto, `m${i}`, `/budget ${argument}`);
			expect(reply).toMatch(/^Usage: \/budget shows/);
			expect(reply).toMatch(/The budget is unchanged: 70,000 tokens\.$/);
		}
		expect(await say(otto, "b1", "/budget")).toMatch(/of its daily budget of 70,000 tokens\.$/);
	});

	it("starts a new day's spend once the UTC day is past", async () => {
		let now = MORNING;
		const { otto } = await openOtto({ now: () => now });
		await say(otto, "s1", "a line that costs a few tokens");
		const yesterday = spentIn(await say(otto, "b1", "/budget"));
		expect(yesterday).toBeGreaterThan(0);

		now = MORNING + DAY;
		expect(await say(otto, "b2", "/budget")).toBe(
			"Today (2026-12-19, UTC) Otto has spent 0 tokens of its daily budget of 2,000,000 tokens.",
		);
		await say(otto, "s2", "another line");
		expect(spentIn(await say(otto, "b3", "/budget"))).toBeGreaterThan(0);
		// A clock set back doesn't start the old day again.
		now = MORNING;
		expect(await say(otto, "b4", "/budget")).toMatch(/^Today \(2026-12-18, UTC\)/);
	});

	it("counts a new day's first answers toward it, when no /budget came before them", async () => {
		const file = sqliteFile();
		let now = MORNING;
		const first = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => now,
		});
		await say(first, "s1", "a line on the first day");
		await first.close();
		const yesterday = await recordedTokens(file);
		expect(yesterday).toBeGreaterThan(0);

		const second = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => now,
		});
		// Past midnight, with Otto open: the next day's first line comes before any /budget.
		now = MORNING + DAY;
		await say(second, "s2", "the first line of the second day");
		const spent = spentIn(await say(second, "b1", "/budget"));
		await second.close();

		const total = await recordedTokens(file);
		expect(total).toBeGreaterThan(yesterday);
		expect(spent).toBe(total - yesterday);
	});

	it("leaves a /budget line out of what the model sees", async () => {
		const { otto } = await openOtto();
		await say(otto, "b1", "/budget");
		// The echo model counts the owner's lines it sees: the /budget line isn't one.
		expect(await say(otto, "s1", "hello")).toBe('heard "hello" (line 1)');
	});
});

describe("past the daily budget", () => {
	/** Otto on node SQLite with a budget of one token, which one answer reaches. */
	async function tiny(file: string, calls: { count: number }, now = () => MORNING) {
		const wakes: Wake[] = [];
		const otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async (wake) => void wakes.push(wake),
			dailyBudgetTokens: 1,
			now,
		});
		return { otto, wakes };
	}

	it("holds a judgment event: stored once by revision, shown, and no model run", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const { otto, wakes } = await tiny(file, calls);
		await say(otto, "s1", "hello");
		expect(calls.count).toBe(1);
		expect(await otto.mayWorkUnprompted()).toBe(false);

		wakes.length = 0;
		await otto.judge(judgment(5));
		await otto.judge(judgment(5));
		await settle();
		expect(calls.count).toBe(1);
		// Nothing runs for it: the host's wake-up isn't armed.
		expect(wakes.some((wake) => wake.active)).toBe(false);
		expect(otto.wake()).toEqual({ active: false });
		await otto.close();

		const entries = await recordedEntries(file);
		expect(entries.filter((entry) => entry.kind === JUDGMENT_ENTRY)).toHaveLength(0);
		const held = entries.filter((entry) => entry.kind === HELD_JUDGMENT_ENTRY);
		expect(held).toHaveLength(1);
		expect(held[0]?.data).toMatchObject({ revision: 5, ticket: KEY, kind: "question" });
	});

	it("still answers the owner's lines, and counts their spend", async () => {
		const calls = { count: 0 };
		const { otto } = await openOtto({ models: echoModels({ calls }), dailyBudgetTokens: 1, now: () => MORNING });
		expect(await say(otto, "s1", "hello")).toBe('heard "hello" (line 1)');
		const before = spentIn(await say(otto, "b1", "/budget"));
		expect(before).toBeGreaterThanOrEqual(1);
		expect(await say(otto, "s2", "still there?")).toBe('heard "still there?" (line 2)');
		expect(calls.count).toBe(2);
		expect(spentIn(await say(otto, "b2", "/budget"))).toBeGreaterThan(before);
	});

	it("posts the notice once a day, across judgment events, owner lines and a restart", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		let now = MORNING;
		const first = await tiny(file, calls, () => now);
		await say(first.otto, "s1", "hello");
		await first.otto.judge(judgment(1));
		await say(first.otto, "s2", "again");
		await first.otto.close();

		const second = await tiny(file, calls, () => now);
		await second.otto.judge(judgment(2));
		await say(second.otto, "s3", "and again");
		expect(await second.otto.mayWorkUnprompted()).toBe(false);
		await second.otto.close();

		const entries = await recordedEntries(file);
		const notices = entries.filter((entry) => entry.kind === BUDGET_NOTICE_ENTRY);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.data).toMatchObject({
			text: expect.stringMatching(
				/^Otto reached today's budget: [\d,]+ tokens spent of 1 token \(2026-12-18, UTC\)\. Unprompted work, such as looking into judgment events, is paused until 00:00 UTC\. Your messages are still answered\.$/,
			),
		});
		// Posted as soon as the first answer crossed it: before the judgment event.
		const order = entries.map((entry) => entry.kind).filter((kind) => kind.startsWith("otto."));
		expect(order[0]).toBe(BUDGET_NOTICE_ENTRY);
		expect(order[1]).toBe(HELD_JUDGMENT_ENTRY);
		expect(calls.count).toBe(3);

		// The next UTC day starts under the budget, with no notice yet.
		now = MORNING + DAY;
		const third = await tiny(file, calls, () => now);
		expect(await third.otto.mayWorkUnprompted()).toBe(true);
		await third.otto.close();
		const after = await recordedEntries(file);
		expect(after.filter((entry) => entry.kind === BUDGET_NOTICE_ENTRY)).toHaveLength(1);
	});

	it("holds a judgment event when an answer crosses the budget between the check and its admission", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		let otto: Otto | undefined;
		let cross = false;
		otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			// The judgment arms the host once its check found the spend under the budget: an owner's answer crosses it then.
			wakeHost: async (wake) => {
				if (!cross || !wake.active || otto === undefined) return;
				cross = false;
				await say(otto, "s1", "hello");
			},
			dailyBudgetTokens: 1,
			now: () => MORNING,
		});
		expect(await otto.mayWorkUnprompted()).toBe(true);
		cross = true;
		await otto.judge(judgment(5));
		await settle();
		expect(cross).toBe(false);
		// Only the owner's line ran.
		expect(calls.count).toBe(1);
		await otto.close();

		const kinds = (await recordedEntries(file)).map((entry) => entry.kind).filter((kind) => kind.startsWith("otto."));
		expect(kinds).toEqual([BUDGET_NOTICE_ENTRY, HELD_JUDGMENT_ENTRY]);
	});

	it("posts the notice when the owner lowers the budget below today's spend", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => MORNING,
		});
		await say(otto, "s1", "hello");
		await say(otto, "b1", "/budget 1");
		await say(otto, "b2", "/budget");
		await otto.close();

		// In the /budget line that first saw the spend over the budget, and only once.
		const commands = (await recordedEntries(file)).flatMap((entry) => ownerCommandOf(entry) ?? []);
		expect(commands.map((command) => [command.text, command.notice !== undefined])).toEqual([
			["/budget 1", true],
			["/budget", false],
		]);
		expect(commands[0]?.notice).toMatch(/^Otto reached today's budget: [\d,]+ tokens spent of 1 token /);
	});

	it("keeps the notice of a lowered budget when another /budget raises it at once after", async () => {
		const file = sqliteFile();
		const otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => MORNING,
		});
		await say(otto, "s1", "hello");
		await Promise.all([say(otto, "b1", "/budget 1"), say(otto, "b2", "/budget 50000")]);
		await settle();
		await otto.close();

		const entries = await recordedEntries(file);
		const commands = entries.flatMap((entry) => ownerCommandOf(entry) ?? []);
		const lowered = commands.find((command) => command.text === "/budget 1");
		const raised = commands.find((command) => command.text === "/budget 50000");
		// Whichever came first, the line that saw the spend over one token keeps its notice; the other has none.
		expect(lowered?.notice).toMatch(/^Otto reached today's budget/);
		expect(raised?.notice).toBeUndefined();
		expect(entries.filter((entry) => entry.kind === BUDGET_NOTICE_ENTRY)).toHaveLength(0);
	});

	it("arms the host before admitting a judgment that became runnable after its first check", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const events: string[] = [];
		let otto: Otto | undefined;
		let raise = false;
		otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			// Whether the Harness already had the judgment to run when the host was armed for it.
			wakeHost: async (wake) => {
				if (wake.active && otto !== undefined) events.push(otto.wake().active ? "armed after" : "armed before");
			},
			dailyBudgetTokens: 1,
			now: () => MORNING,
		});
		await say(otto, "s1", "hello");
		expect(await otto.mayWorkUnprompted()).toBe(false);
		// The owner raises the budget while the judgment's first check, past the budget, is done.
		const original = otto.mayWorkUnprompted.bind(otto);
		otto.mayWorkUnprompted = async () => {
			const may = await original();
			if (raise) {
				raise = false;
				await say(otto as Otto, "b1", "/budget 50000");
			}
			return may;
		};
		raise = true;
		events.length = 0;
		await otto.judge(judgment(5));
		await vi.waitFor(() => expect(calls.count).toBe(2));
		await settle();
		await otto.close();

		// Armed before the runnable judgment was stored.
		expect(events[0]).toBe("armed before");
		const entries = await recordedEntries(file);
		expect(entries.filter((entry) => entry.kind === JUDGMENT_ENTRY)).toHaveLength(1);
		expect(entries.filter((entry) => entry.kind === HELD_JUDGMENT_ENTRY)).toHaveLength(0);
	});

	it("looks into judgment events under the budget, as before", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		const otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			now: () => MORNING,
		});
		expect(await otto.mayWorkUnprompted()).toBe(true);
		await otto.judge(judgment(7));
		await vi.waitFor(() => expect(calls.count).toBe(1));
		await settle();
		await otto.close();
		const entries = await recordedEntries(file);
		expect(entries.filter((entry) => entry.kind === JUDGMENT_ENTRY)).toHaveLength(1);
		expect(entries.filter((entry) => entry.kind === HELD_JUDGMENT_ENTRY)).toHaveLength(0);
		expect(entries.filter((entry) => entry.kind === BUDGET_NOTICE_ENTRY)).toHaveLength(0);
	});
});

describe("the reset at 00:00 UTC (the host's alarm)", () => {
	const MIDNIGHT = Date.UTC(2026, 11, 19);

	it("is due at the next 00:00 UTC, strictly after now", () => {
		expect(nextUtcMidnight(MORNING)).toBe(MIDNIGHT);
		expect(nextUtcMidnight(MIDNIGHT - 1)).toBe(MIDNIGHT);
		expect(nextUtcMidnight(MIDNIGHT)).toBe(MIDNIGHT + DAY);
		expect(nextUtcMidnight(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe(Date.UTC(2027, 0, 1));
	});

	it("starts the new day: spend from 0, the notice again, and judgment events looked into again", async () => {
		const file = sqliteFile();
		const calls = { count: 0 };
		let now = MORNING;
		const wakes: Wake[] = [];
		const otto = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async (wake) => void wakes.push(wake),
			dailyBudgetTokens: 1,
			now: () => now,
		});
		open.push(otto);
		await say(otto, "s1", "hello");
		await otto.judge(judgment(1));
		expect(calls.count).toBe(1);
		expect(await otto.mayWorkUnprompted()).toBe(false);

		// Past midnight, before the alarm: the ledger is still on yesterday, and its reset stays due (not tomorrow's).
		expect(otto.nextReset()).toBe(MIDNIGHT);
		now = MIDNIGHT + 1_000;
		expect(otto.nextReset()).toBe(MIDNIGHT);
		expect(await otto.budgetDay()).toBe("2026-12-18");

		// The alarm at midnight: the reset runs no model and arms no wake-up.
		wakes.length = 0;
		await otto.resetIfDue();
		// It moved the stored ledger itself, before anything that reads the budget could.
		expect(await otto.budgetDay()).toBe("2026-12-19");
		expect(otto.nextReset()).toBe(MIDNIGHT + DAY);
		expect(wakes).toEqual([]);
		expect(otto.wake()).toEqual({ active: false });
		expect(calls.count).toBe(1);
		// The owner's budget is unchanged; today's spend starts from 0 on the new UTC day.
		expect(await say(otto, "b1", "/budget")).toBe(
			"Today (2026-12-19, UTC) Otto has spent 0 tokens of its daily budget of 1 token.",
		);
		// A second alarm the same day changes nothing.
		await otto.resetIfDue();
		expect(spentIn(await say(otto, "b2", "/budget"))).toBe(0);

		// Unprompted work runs again: the judgment event is looked into by the model.
		expect(await otto.mayWorkUnprompted()).toBe(true);
		await otto.judge(judgment(2));
		await vi.waitFor(() => expect(calls.count).toBe(2));
		// It reached the new day's budget: a new notice, for the new day.
		await vi.waitFor(async () => expect(await otto.mayWorkUnprompted()).toBe(false));
		await settle();
		await otto.close();
		open.splice(open.indexOf(otto), 1);

		const entries = await recordedEntries(file);
		const notices = entries
			.filter((entry) => entry.kind === BUDGET_NOTICE_ENTRY)
			.map((entry) => (entry.data as { text: string }).text);
		expect(notices).toHaveLength(2);
		expect(notices[0]).toMatch(/\(2026-12-18, UTC\)/);
		expect(notices[1]).toMatch(/\(2026-12-19, UTC\)/);
		expect(entries.filter((entry) => entry.kind === HELD_JUDGMENT_ENTRY)).toHaveLength(1);
		expect(entries.filter((entry) => entry.kind === JUDGMENT_ENTRY)).toHaveLength(1);
	});
});

describe("a /budget line", () => {
	it("is read as show, set, or malformed; any other line is not one", () => {
		expect(budgetCommand("/budget")).toEqual({ kind: "show" });
		expect(budgetCommand("  /budget  ")).toEqual({ kind: "show" });
		expect(budgetCommand("/budget 50000")).toEqual({ kind: "set", tokens: 50_000 });
		expect(budgetCommand("/budget 0")).toEqual({ kind: "malformed" });
		expect(budgetCommand("/budget 5 6")).toEqual({ kind: "malformed" });
		expect(budgetCommand("/budgets")).toBeUndefined();
		expect(budgetCommand("what's my /budget")).toBeUndefined();
	});
});

describe("the host's daily budget setting", () => {
	it("defaults to 2,000,000 tokens, and takes a positive whole number", () => {
		expect(parseDailyBudget(undefined)).toBe(2_000_000);
		expect(parseDailyBudget("")).toBe(2_000_000);
		expect(parseDailyBudget("50000")).toBe(50_000);
		expect(() => parseDailyBudget("0")).toThrow(/positive whole number/);
		expect(() => parseDailyBudget("lots")).toThrow(/positive whole number/);
	});
});
