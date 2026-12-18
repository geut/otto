import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryReads } from "../src/factory.ts";
import { Otto } from "../src/otto.ts";
import type { ReadFailure, ReadResult, StatsData, StatusData, TicketData } from "../src/protocol.ts";
import { toSayId } from "../src/protocol.ts";
import { ageText, asOfText, SNAPSHOT_TICKETS, sameWindow, snapshotLabel, withTicket } from "../src/snapshot.ts";
import { ECHO_MODEL, type EchoModelOptions, echoModels } from "../src/testing.ts";

const status: StatusData = {
	tickets: [
		{
			key: "geut-otto-7-ab6b5d15",
			displayRef: "geut/otto#7",
			title: "Otto knows the factory's state",
			stage: "work",
			status: "active",
			statusReason: null,
			needsUser: false,
			progress: { done: 3, total: 5, current: "04/05 Last-known state" },
			updatedAt: "2026-12-13T11:00:00.000Z",
		},
	],
	more: false,
	agents: [],
};

const ticketOf = (n: number): TicketData => ({
	ticket: {
		key: `geut-otto-${n}-0badc0de`,
		displayRef: `geut/otto#${n}`,
		title: `Ticket ${n}`,
		stage: "work",
		status: "waiting_for_user",
		statusReason: "The agent asked a question.",
		needsUser: true,
		progress: { done: 1, total: 3, current: null },
		updatedAt: "2026-12-13T09:30:00.000Z",
	},
	attention: [{ kind: "agent_question", status: "open", question: "USD or tokens?" }],
	runs: [],
	moreRuns: false,
	newerRuns: false,
});

const stats: StatsData = { started: 11, handedOff: 4, mergeRate: 0.75, costUsd: 110, neededAPerson: 5 };

/** A factory the test switches: live answers, or every read failing with `failure`. */
function factory() {
	const state: {
		failure: ReadFailure | undefined;
		reads: number;
		only?: string;
		/** Fail only the stats read with this window (`from`, or "" for all time). */
		onlyFrom?: string;
	} = {
		failure: undefined,
		reads: 0,
	};
	const reads: FactoryReads = {
		read: async (name, params): Promise<ReadResult> => {
			state.reads += 1;
			const window = name === "stats" ? (params?.from ?? "") : undefined;
			if (
				state.failure !== undefined &&
				(state.only === undefined || state.only === name) &&
				(state.onlyFrom === undefined || state.onlyFrom === window)
			) {
				return { ok: false, failure: state.failure };
			}
			if (name === "status") return { ok: true, data: status };
			if (name === "stats") return { ok: true, data: stats };
			const n = Number(/#(\d+)$/.exec(params?.ticket ?? "")?.[1] ?? /-(\d+)-/.exec(params?.ticket ?? "")?.[1]);
			return { ok: true, data: ticketOf(n) };
		},
	};
	return { state, reads };
}

const toolCalls = [
	{
		line: /^both /,
		tool: "factory_status",
		also: [{ tool: "factory_ticket", args: (line: string) => ({ ticket: line.split(" ")[1] ?? "" }) }],
	},
	{ line: /running/, tool: "factory_status" },
	{ line: /^ticket /, tool: "factory_ticket", args: (line: string) => ({ ticket: line.split(" ")[1] ?? "" }) },
	{ line: /^stats from (\S+)/, tool: "factory_stats", args: (line: string) => ({ from: line.split(" ")[2] ?? "" }) },
	{ line: /^stats$/, tool: "factory_stats" },
	{
		line: /^compare stats from (\S+)/,
		tool: "factory_stats",
		args: (line: string) => ({ from: line.split(" ")[3] ?? "" }),
		also: [{ tool: "factory_stats" }],
	},
];

const opened: Otto[] = [];
afterEach(async () => {
	for (const otto of opened.splice(0)) await otto.close().catch(() => {});
});

async function open(storage: Storage, reads: FactoryReads, answerWith?: EchoModelOptions["answerWith"]) {
	const otto = await Otto.open({
		storage,
		models: echoModels({ toolCalls, ...(answerWith === undefined ? {} : { answerWith }) }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		factory: reads,
	});
	opened.push(otto);
	let n = 0;
	const say = async (text: string) => {
		n += 1;
		const outcome = await otto.say({ sayId: toSayId(`${Date.now()}-${n}-${text}`), text });
		if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
		return outcome.text;
	};
	return { otto, say };
}

const BRIDGE_DOWN: ReadFailure = { kind: "bridge_unreachable", detail: "no bridge is linked" };
const FACTORY_DOWN: ReadFailure = { kind: "factory_unreachable", detail: "can't connect to the factory" };
/** The label Otto puts on a reply when a read in it came from the Snapshot. */
const LABEL = /^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\n/;
const AS_OF = /taken at \d\d:\d\d UTC \(less than a minute ago\)/;

describe("the Snapshot", () => {
	it("says there is no Snapshot yet before any successful read, instead of inventing state", async () => {
		const { state, reads } = factory();
		state.failure = BRIDGE_DOWN;
		const { say } = await open(new MemoryStorage(), reads);
		const text = await say("what's running?");
		expect(text).toBe(
			"[Not live: the factory can't be reached, and there is no Snapshot of the factory's status yet, so Otto " +
				"doesn't know it.]\n" +
				"bridge_unreachable: the factory bridge can't be reached (no bridge is linked), so the " +
				"factory can't be read right now. There is no Snapshot of the factory yet. Otto doesn't know this part of the " +
				"factory's state.",
		);
		expect(text).not.toContain("Open tickets");
	});

	it.each([
		["bridge_unreachable", BRIDGE_DOWN],
		["factory_unreachable", FACTORY_DOWN],
	])("answers what's running from the Snapshot, with its age, on %s", async (kind, failure) => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		const live = await say("what's running?");
		// A live answer is not labelled as a Snapshot.
		expect(live).toMatch(/^factory_status answered: Quoted strings/);
		expect(live).not.toMatch(/Snapshot|Not live/);

		state.failure = failure;
		const text = await say("what's running now?");
		expect(text).toMatch(new RegExp(`^${LABEL.source.slice(1)}factory_status answered: Not live: ${kind}: `));
		expect(text).toMatch(AS_OF);
		expect(text).toContain("Answering from Otto's Snapshot of the factory's status");
		expect(text).toContain('- geut/otto#7 (geut-otto-7-ab6b5d15): "Otto knows the factory\'s state"; stage work');
	});

	it.each([
		["factory_error", { kind: "factory_error", type: "insufficient_scope", status: 403 } as ReadFailure],
		["refused", { kind: "refused", reason: "no factory token configured" } as ReadFailure],
	])("does not fall back on %s", async (_kind, failure) => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		await say("what's running?");
		await say("ticket geut/otto#9");
		await say("stats");
		state.failure = failure;
		for (const line of ["what's running now?", "ticket geut/otto#9", "stats"]) {
			const text = await say(line);
			expect(text).toMatch(/^factory_\w+ failed: (factory_error|refused): /);
			expect(text).not.toContain("Snapshot");
		}
	});

	it("answers about a ticket it read from the Snapshot, by key or ref, and says it has none of another", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		expect(await say("ticket geut/otto#9")).not.toMatch(/Snapshot|Not live/);
		state.failure = FACTORY_DOWN;
		for (const name of ["geut/otto#9", "geut-otto-9-0badc0de"]) {
			const text = await say(`ticket ${name}`);
			expect(text).toMatch(
				/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\nfactory_ticket answered: Not live: factory_unreachable: /,
			);
			expect(text).toContain("Answering from Otto's Snapshot of ticket geut/otto#");
			expect(text).toMatch(AS_OF);
			expect(text).toContain('Open questions for the owner (1):\n- agent_question (open): "USD or tokens?"');
		}
		expect(await say("ticket geut/otto#8")).toBe(
			"[Not live: the factory can't be reached, and there is no Snapshot of ticket geut/otto#8 yet, so Otto doesn't " +
				"know it.]\n" +
				"factory_unreachable: the bridge is linked, but the factory can't be reached (can't " +
				'connect to the factory). There is no Snapshot of ticket "geut/otto#8". Otto doesn\'t know this part of the ' +
				"factory's state.",
		);
	});

	it("labels a Snapshot reply as not live, with its age, even when the model drops that from its wording", async () => {
		const { state, reads } = factory();
		// A model that words the stored tickets as if they were current, leaving out "Not live" and the age.
		const { say } = await open(new MemoryStorage(), reads, ({ text }) => {
			const ticket = /- (geut\/otto#\d+)[^;]*; stage (\w+)/.exec(text);
			return ticket === null ? "I couldn't tell." : `${ticket[1]} is in ${ticket[2]} right now.`;
		});
		// Live: the model's words as they are, unlabelled.
		expect(await say("what's running?")).toBe("geut/otto#7 is in work right now.");
		expect(await say("ticket geut/otto#9")).toBe("geut/otto#9 is in work right now.");

		state.failure = FACTORY_DOWN;
		const status = await say("what's running now?");
		expect(status).toMatch(LABEL);
		expect(status).toMatch(/Snapshot \(the factory's status as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\n/);
		expect(status.endsWith("\ngeut/otto#7 is in work right now.")).toBe(true);
		const ticket = await say("ticket geut/otto#9");
		expect(ticket).toMatch(
			/^\[Not live: .*Snapshot \(ticket geut\/otto#9 as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\n/,
		);
		// A Snapshot read in an earlier reply doesn't label a later live one.
		state.failure = undefined;
		expect(await say("what's running again?")).toBe("geut/otto#7 is in work right now.");
		// No Snapshot to answer from: the reply says so and why, and none of the model's words, which nothing backs.
		state.failure = BRIDGE_DOWN;
		expect(await say("ticket geut/otto#8")).toBe(
			"[Not live: the factory can't be reached, and there is no Snapshot of ticket geut/otto#8 yet, so Otto doesn't " +
				"know it.]\nbridge_unreachable: the factory bridge can't be reached (no bridge is linked), so the factory can't be " +
				"read right now. There is no Snapshot of ticket \"geut/otto#8\". Otto doesn't know this part of the factory's state.",
		);
	});

	it("says there is no Snapshot, and shows no invented state, before any read and for a ticket it never read", async () => {
		const { state, reads } = factory();
		// A model that ignores the tool's error and words a guess as current state.
		const INVENTED = "Everything is running smoothly right now.";
		const { say } = await open(new MemoryStorage(), reads, () => INVENTED);
		state.failure = FACTORY_DOWN;
		const first = await say("what's running?");
		expect(first).toBe(
			"[Not live: the factory can't be reached, and there is no Snapshot of the factory's status yet, so Otto " +
				"doesn't know it.]\nfactory_unreachable: the bridge is linked, but the factory can't be reached (can't connect " +
				"to the factory). There is no Snapshot of the factory yet. Otto doesn't know this part of the factory's state.",
		);
		expect(first).not.toContain(INVENTED);
		state.failure = undefined;
		await say("what's running now?");
		state.failure = BRIDGE_DOWN;
		const never = await say("ticket geut/otto#5");
		expect(never).toMatch(
			/^\[Not live: the factory can't be reached, and there is no Snapshot of ticket geut\/otto#5 yet, so Otto doesn't know it\.\]\nbridge_unreachable: .*There is no Snapshot of ticket "geut\/otto#5"\./,
		);
		expect(never).not.toContain(INVENTED);
		// A reply with one read from the Snapshot and one with none says both, and keeps the model's words, which the
		// Snapshot part backs.
		expect(await say("both geut/otto#5")).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \(the factory's status as of [^)]*\)\)\. And there is no Snapshot of ticket geut\/otto#5 yet, so Otto doesn't know it\.\]\n/,
		);
		// A live read and a missing one: what was read live is named too.
		state.only = "ticket";
		expect(await say("both geut/otto#5")).toBe(
			"[Partly live: the factory's status was read live. The factory couldn't be reached for the rest, and there is " +
				"no Snapshot of ticket geut/otto#5 yet, so Otto doesn't know it.]\n" +
				`${INVENTED}\n${INVENTED}`,
		);
	});

	it("labels only the parts of a mixed reply that came from the Snapshot, each with its age", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads, ({ text }) => {
			const ticket = /- (geut\/otto#\d+)[^;]*; stage (\w+)/.exec(text);
			return ticket === null ? "I couldn't tell." : `${ticket[1]} is in ${ticket[2]} right now.`;
		});
		await say("ticket geut/otto#9");
		// The status read succeeds live; the bridge drops before the ticket read, which falls back to the Snapshot.
		state.only = "ticket";
		state.failure = BRIDGE_DOWN;
		const text = await say("both geut/otto#9");
		expect(text).toMatch(
			/^\[Partly live: the factory's status was read live\. The factory couldn't be reached for the rest, so it is from Otto's Snapshot, not live \(ticket geut\/otto#9 as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\n/,
		);
		expect(text).not.toContain("this answer is from Otto's Snapshot");
		expect(text).toContain("\ngeut/otto#7 is in work right now.\ngeut/otto#9 is in work right now.");
		// Both live: no label.
		state.failure = undefined;
		expect(await say("both geut/otto#9")).toBe("geut/otto#7 is in work right now.\ngeut/otto#9 is in work right now.");
	});

	it("tells two stats windows in one reply apart: the stale one from the Snapshot, the other live", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads, ({ text }) => text.split("\n")[0] ?? "");
		await say("stats from 2026-12-08");
		// Last week's totals can't be read now and come from the Snapshot; the all-time ones are read live.
		state.only = "stats";
		state.onlyFrom = "2026-12-08";
		state.failure = BRIDGE_DOWN;
		const text = await say("compare stats from 2026-12-08");
		expect(text.split("\n")[0]).toMatch(
			/^\[Partly live: the factory's stats \(all time\) was read live\. The factory couldn't be reached for the rest, so it is from Otto's Snapshot, not live \(the factory's stats \(tickets started from 2026-12-08\) as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]$/,
		);
	});

	it("names each Snapshot part and its own age, and the live parts of a mixed reply", () => {
		const at = Date.parse("2026-12-15T14:02:30.000Z");
		const now = at + 12 * 60_000;
		expect(snapshotLabel([{ source: "live", part: "the factory's status" }], now)).toBeUndefined();
		// A live read is never hidden by a Snapshot read of the same name.
		expect(
			snapshotLabel(
				[
					{ source: "snapshot", part: "the factory's status", at },
					{ source: "live", part: "the factory's status" },
				],
				now,
			),
		).toMatch(/^\[Partly live: the factory's status was read live\./);
		expect(snapshotLabel([], now)).toBeUndefined();
		expect(
			snapshotLabel(
				[
					{ source: "snapshot", part: "the factory's status", at },
					{ source: "snapshot", part: "ticket geut/otto#9", at: at - 3 * 3_600_000 },
				],
				now,
			),
		).toBe(
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of " +
				"14:02 UTC (12 minutes ago); ticket geut/otto#9 as of 11:02 UTC (3 hours ago)).]",
		);
		expect(
			snapshotLabel(
				[
					{ source: "live", part: "the factory's status" },
					{ source: "live", part: "the factory's stats (all time)" },
					{ source: "snapshot", part: "ticket geut/otto#9", at },
				],
				now,
			),
		).toBe(
			"[Partly live: the factory's status and the factory's stats (all time) were read live. The factory couldn't be reached " +
				"for the rest, so it is from Otto's Snapshot, not live (ticket geut/otto#9 as of 14:02 UTC (12 minutes ago)).]",
		);
	});

	it("labels the Snapshot's age as it grows", () => {
		const at = Date.parse("2026-12-15T14:02:30.000Z");
		expect(snapshotLabel([{ source: "snapshot", part: "the factory's status", at }], at + 12 * 60_000)).toBe(
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of " +
				"14:02 UTC (12 minutes ago)).]",
		);
	});

	it("answers stats from the Snapshot for the same window however its dates are spelled, not for another", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		await say("stats from 2026-12-01");
		state.failure = FACTORY_DOWN;
		for (const from of ["2026-12-01", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00.000Z"]) {
			const text = await say(`stats from ${from}`);
			expect(text).toContain("Answering from Otto's Snapshot of the factory's stats");
		}
		for (const from of ["2026-12-02", "2026-12-01T00:00:01Z"]) {
			expect(await say(`stats from ${from}`)).toMatch(/There is no Snapshot of these stats\./);
		}
		expect(await say("stats")).toMatch(/There is no Snapshot of these stats\./);
	});

	it("matches stats windows by their bounds", () => {
		expect(sameWindow({ from: "2026-12-01" }, { from: "2026-12-01T00:00:00.000Z" })).toBe(true);
		expect(sameWindow({ to: "2026-12-31T00:00:00Z" }, { to: "2026-12-31" })).toBe(true);
		expect(sameWindow({ from: "2026-12-01" }, { from: "2026-12-01", to: "2026-12-31" })).toBe(false);
		expect(sameWindow({ from: "2026-12-01" }, { to: "2026-12-01" })).toBe(false);
		expect(sameWindow({}, {})).toBe(true);
	});

	it("answers stats from the Snapshot for the window it read, and has none of another window", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		await say("stats");
		state.failure = BRIDGE_DOWN;
		const text = await say("stats");
		expect(text).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\nfactory_stats answered: Not live: bridge_unreachable: /,
		);
		expect(text).toContain("Answering from Otto's Snapshot of the factory's stats");
		expect(text).toContain("Factory totals (all tickets):\n- tickets started: 11");
		expect(await say("stats from 2026-12-01")).toMatch(
			/^\[Not live: the factory can't be reached, and there is no Snapshot of the factory's stats \(tickets started from 2026-12-01\) yet, so Otto doesn't know it\.\]\nbridge_unreachable: .*There is no Snapshot of these stats\./,
		);
	});

	it("keeps only the most recently read ticket details", async () => {
		const { state, reads } = factory();
		const { say } = await open(new MemoryStorage(), reads);
		for (let n = 1; n <= SNAPSHOT_TICKETS + 1; n++) await say(`ticket geut/otto#${n}`);
		// Read again, ticket 1 moves to the front (not in twice), and ticket 2 is now the oldest: past the bound, it goes.
		await say("ticket geut/otto#1");
		state.failure = BRIDGE_DOWN;
		const kept = [1, ...Array.from({ length: SNAPSHOT_TICKETS - 1 }, (_, i) => i + 3)];
		for (const n of kept) expect(await say(`ticket geut/otto#${n}`)).toContain("Snapshot of ticket geut/otto#");
		expect(await say("ticket geut/otto#2")).toContain('There is no Snapshot of ticket "geut/otto#2"');
	});

	it("keeps a ticket's latest details only", () => {
		const older = { at: 1, data: ticketOf(9) };
		const newer = { at: 2, data: { ...ticketOf(9), moreRuns: true } };
		expect(withTicket(withTicket([], older), newer)).toEqual([newer]);
	});

	it("keeps the newest reads by when they were read, whatever order they arrive in", () => {
		const full = Array.from({ length: SNAPSHOT_TICKETS }, (_, n) => ({ at: 100 + n, data: ticketOf(n + 1) }));
		let tickets = full.reduce((kept, read) => withTicket(kept, read), [] as ReturnType<typeof withTicket>);
		// A read older than all of them, of another ticket, arriving last (a delayed judgment event): nothing changes.
		expect(withTicket(tickets, { at: 50, data: ticketOf(42) })).toEqual(tickets);
		// Older than some: it takes the oldest one's place.
		tickets = withTicket(tickets, { at: 103.5, data: ticketOf(42) });
		expect(tickets.map(({ at }) => at)).toEqual([109, 108, 107, 106, 105, 104, 103.5, 103, 102, 101]);
		// Older details of a ticket kept don't replace its newer ones.
		expect(withTicket(tickets, { at: 1, data: { ...ticketOf(5), moreRuns: true } })).toEqual(tickets);
	});

	it("survives Otto being reopened on its SQLite storage", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-core-")), "otto.sqlite");
		const { state, reads } = factory();
		const first = await open(await openNodeSqliteStorage(file), reads);
		await first.say("what's running?");
		await first.say("ticket geut/otto#9");
		await first.say("stats");
		await first.otto.close();

		state.failure = BRIDGE_DOWN;
		const { say } = await open(await openNodeSqliteStorage(file), reads);
		expect(await say("what's running?")).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\nfactory_status answered: Not live: .*Snapshot of the factory's status/,
		);
		expect(await say("ticket geut-otto-9-0badc0de")).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\nfactory_ticket answered: Not live: .*Snapshot of ticket geut\/otto#9/,
		);
		expect(await say("stats")).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \([^\n]*\)\.\]\nfactory_stats answered: Not live: .*Snapshot of the factory's stats/,
		);
	});
});

describe("the Snapshot's age", () => {
	const at = Date.parse("2026-12-15T14:02:30.000Z");
	it.each([
		[0, "14:02 UTC (less than a minute ago)"],
		[59_999, "14:02 UTC (less than a minute ago)"],
		[60_000, "14:02 UTC (1 minute ago)"],
		[12 * 60_000, "14:02 UTC (12 minutes ago)"],
		[3 * 3_600_000 + 5 * 60_000, "14:02 UTC (3 hours ago)"],
		[10 * 3_600_000, "2026-12-15 14:02 UTC (10 hours ago)"],
		[2 * 86_400_000, "2026-12-15 14:02 UTC (2 days ago)"],
	])("%d ms later reads as %s", (later, text) => {
		expect(asOfText(at, at + later)).toBe(text);
	});

	it("never says a Snapshot is from the future", () => {
		expect(ageText(at, at - 5_000)).toBe("less than a minute ago");
	});
});
