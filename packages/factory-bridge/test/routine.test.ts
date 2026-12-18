import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadResult, StatusData } from "@otto/core/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventState } from "../src/event-state.ts";
import { Factory } from "../src/factory.ts";
import { EventFollower } from "../src/follower.ts";
import { RoutineUpdates } from "../src/routine.ts";
import { FACTORY_TOKEN, setTicket, startFakeFactory } from "./fake-factory.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const run of cleanup.splice(0).reverse()) await run();
});

const STATUS: StatusData = { tickets: [], more: false, agents: [] };

function batcher(options: { everyMs?: number; read?: () => Promise<ReadResult> } = {}) {
	const sent: StatusData[] = [];
	const state = { online: true, reads: 0 };
	const routine = new RoutineUpdates({
		read: async () => {
			state.reads += 1;
			return options.read ? options.read() : { ok: true, data: STATUS };
		},
		online: () => state.online,
		send: (data) => {
			sent.push(data);
			return true;
		},
		...(options.everyMs === undefined ? {} : { everyMs: options.everyMs }),
	});
	cleanup.push(() => routine.stop());
	return { routine, sent, state };
}

describe("routine Snapshot updates", () => {
	it("send at most one update a minute, however many routine events come", async () => {
		vi.useFakeTimers();
		const { routine, sent, state } = batcher();
		routine.routine();
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
		expect(routine.sentAt).toBe(Date.now());

		// A burst inside the minute: held back, then one update when the minute is up.
		for (let i = 0; i < 50; i += 1) {
			routine.routine();
			await vi.advanceTimersByTimeAsync(500);
		}
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(35_000);
		expect(sent).toHaveLength(2);
		expect(state.reads).toBe(2);

		// No events, no updates.
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(sent).toHaveLength(2);
		expect(state.reads).toBe(2);
	});

	it("keeps whole intervals between sends when a read is slow", async () => {
		vi.useFakeTimers();
		let readMs = 4_000;
		const sentAt: number[] = [];
		const routine = new RoutineUpdates({
			read: async () => {
				await new Promise((resolve) => setTimeout(resolve, readMs));
				return { ok: true, data: STATUS };
			},
			online: () => true,
			send: () => {
				sentAt.push(Date.now());
				return true;
			},
		});
		cleanup.push(() => routine.stop());
		routine.routine();
		await vi.advanceTimersByTimeAsync(1_000);
		// An event while the slow first read runs; the second read is fast.
		routine.routine();
		readMs = 0;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(sentAt).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(56_500);
		expect(sentAt).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sentAt).toHaveLength(2);
		expect((sentAt[1] ?? 0) - (sentAt[0] ?? 0)).toBeGreaterThanOrEqual(60_000);
	});

	it("waits out an interval longer than a Node timer can, instead of firing early", async () => {
		vi.useFakeTimers();
		const DAY = 24 * 60 * 60_000;
		const { routine, sent } = batcher({ everyMs: 30 * DAY });
		routine.routine();
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
		routine.routine();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(29 * DAY);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(DAY);
		expect(sent).toHaveLength(2);
	});

	it("takes the interval it is given", async () => {
		vi.useFakeTimers();
		const { routine, sent } = batcher({ everyMs: 1_000 });
		for (let i = 0; i < 30; i += 1) {
			routine.routine();
			await vi.advanceTimersByTimeAsync(100);
		}
		// 3 s of events: one at once, then one a second.
		expect(sent.length).toBeGreaterThanOrEqual(3);
		expect(sent.length).toBeLessThanOrEqual(4);
	});

	it("sends nothing when the status read fails, and tries again on the next routine event", async () => {
		vi.useFakeTimers();
		let fail = true;
		const { routine, sent, state } = batcher({
			read: async () => (fail ? { ok: false, failure: { kind: "factory_unreachable" } } : { ok: true, data: STATUS }),
		});
		routine.routine();
		await vi.advanceTimersByTimeAsync(0);
		expect(state.reads).toBe(1);
		expect(sent).toEqual([]);
		expect(routine.sentAt).toBeUndefined();
		// Nothing more without an event.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(state.reads).toBe(1);
		fail = false;
		routine.routine();
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
	});

	it("reads and sends nothing while Otto is offline; the next routine event once it is back sends one", async () => {
		vi.useFakeTimers();
		const { routine, sent, state } = batcher();
		state.online = false;
		routine.routine();
		routine.routine();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(state.reads).toBe(0);
		expect(sent).toEqual([]);
		state.online = true;
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(sent).toEqual([]);
		routine.routine();
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
	});
});

describe("the event follower and routine updates", () => {
	it("reads the factory's status for Otto after routine events only, at most once an interval", async () => {
		const factory = await startFakeFactory();
		cleanup.push(() => factory.stop());
		const home = mkdtempSync(join(tmpdir(), "otto-routine-"));
		const reader = new Factory({ url: new URL(factory.url), token: FACTORY_TOKEN });
		const sent: StatusData[] = [];
		const routine = new RoutineUpdates({
			read: () => reader.read("status", undefined),
			online: () => true,
			send: (data) => {
				sent.push(data);
				return true;
			},
			everyMs: 60_000,
		});
		cleanup.push(() => routine.stop());
		const judgments: number[] = [];
		const follower = new EventFollower({
			factory: reader,
			state: new EventState(join(home, "events.json")),
			silenceMs: 2_000,
			onJudgment: ({ revision }) => judgments.push(revision),
			onRoutine: () => routine.routine(),
		});
		cleanup.push(() => follower.stop());
		follower.start();
		await vi.waitFor(() => expect(follower.status).toBe("following"));

		const ACTIVE = "geut-otto-5-12345678";
		const QUESTION = "geut-otto-8-3e8e6d10";
		setTicket(factory, ACTIVE, { status: "active" });
		setTicket(factory, QUESTION, { status: "failed" });
		let last = 0;
		for (let i = 0; i < 20; i += 1) last = factory.emit(i % 2 === 0 ? "card" : "run_started", i % 2 ? ACTIVE : null);
		await vi.waitFor(() => expect(follower.revision).toBe(last), { timeout: 5_000 });
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]?.tickets.length).toBeGreaterThan(0);
		// A judgment event isn't routine: it goes on at once, with no status read for it.
		const statusReads = () => factory.requests.filter(({ path }) => path === "/v1/tickets?status=open").length;
		const reads = statusReads();
		const judged = factory.emit("worktree_failed", QUESTION);
		await vi.waitFor(() => expect(judgments).toEqual([judged]));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sent).toHaveLength(1);
		expect(statusReads()).toBe(reads);
	});
});
