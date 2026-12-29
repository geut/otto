// When the bridge reads the factory again for Otto, and what it does with a read that gives no view.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryView } from "@otto/core/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventState } from "../src/event-state.ts";
import { Factory, type ViewRead } from "../src/factory.ts";
import { EventFollower } from "../src/follower.ts";
import { Reconciler, type ReconcilerOptions, VIEW_TRIES } from "../src/reconcile.ts";
import { FACTORY_TOKEN, setTicket, startFakeFactory } from "./fake-factory.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const run of cleanup.splice(0).reverse()) await run();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const VIEW: FactoryView = { readAt: 1, tickets: [], agents: [] };
const TORN: ViewRead = { ok: false, retry: true, why: "it changed" };

function reconciler(options: Partial<ReconcilerOptions> = {}) {
	/** When each read started, and each view was sent. */
	const reads: number[] = [];
	const sent: number[] = [];
	const lines: string[] = [];
	const state: { online: boolean; answer: ViewRead; readMs: number } = {
		online: true,
		answer: { ok: true, view: VIEW },
		readMs: 0,
	};
	const made = new Reconciler({
		read: async () => {
			reads.push(Date.now());
			if (state.readMs > 0) await new Promise((resolve) => setTimeout(resolve, state.readMs));
			return state.answer;
		},
		online: () => state.online,
		send: () => {
			sent.push(Date.now());
			return true;
		},
		log: (line) => lines.push(line),
		...options,
	});
	cleanup.push(() => made.stop());
	return { made, reads, sent, lines, state };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("the reconciler", () => {
	beforeEach(() => void vi.useFakeTimers());

	it("reads nothing before Otto's welcome, then sends a view at once and one every backstop interval", async () => {
		const { made, reads, sent } = reconciler();
		await pass(DAY);
		expect(reads).toEqual([]);
		made.welcomed();
		await pass(0);
		expect(sent).toHaveLength(1);
		expect(made.report).toEqual({ sentAt: Date.now(), triedAt: Date.now(), problem: null });
		await pass(5 * MINUTE - 1);
		expect(sent).toHaveLength(1);
		await pass(1);
		expect(sent).toHaveLength(2);
		await pass(10 * MINUTE);
		expect(sent).toHaveLength(4);
	});

	it("reads at most once a routine interval however many events come", async () => {
		const { made, reads, sent } = reconciler({ reconcileEveryMs: DAY });
		made.changed();
		await pass(0);
		expect(sent).toHaveLength(1);
		for (let i = 0; i < 100; i += 1) {
			made.changed();
			await pass(500);
		}
		expect(reads).toHaveLength(1);
		await pass(10_000);
		expect(reads).toHaveLength(2);
		// Nothing more without an event, until the backstop.
		await pass(DAY / 2);
		expect(reads).toHaveLength(2);
	});

	it("sends a view at once after another welcome, even inside the routine interval", async () => {
		const { made, sent } = reconciler();
		made.welcomed();
		await pass(1_000);
		made.changed();
		made.welcomed();
		await pass(0);
		expect(sent).toHaveLength(2);
		// That view holds what the event told of too.
		await pass(2 * MINUTE);
		expect(sent).toHaveLength(2);
	});

	it("tells of a read that gave no view after its last try, not of one it retries or gives up", async () => {
		let failed = 0;
		const { made, reads, state } = reconciler({
			failed: () => {
				failed += 1;
			},
		});
		state.answer = TORN;
		made.welcomed();
		await pass(0);
		expect([reads.length, failed]).toEqual([1, 0]);
		await pass(MINUTE);
		expect([reads.length, failed]).toEqual([VIEW_TRIES, 1]);
		// Again on the next failure: Otto may have missed the first.
		await pass(5 * MINUTE);
		expect(failed).toBe(2);
		// Not linked by the time it is read: the next welcome brings another.
		state.readMs = 1_000;
		made.welcomed();
		await pass(500);
		state.online = false;
		await pass(MINUTE);
		expect(failed).toBe(2);
	});

	it("reads one at a time: whatever asks during a read gets one more after it", async () => {
		const { made, reads, sent, state } = reconciler();
		state.readMs = 4_000;
		made.welcomed();
		await pass(1_000);
		made.changed();
		made.changed();
		await pass(MINUTE - 1_001);
		expect(reads).toHaveLength(1);
		await pass(2 * MINUTE);
		expect(reads).toHaveLength(2);
		expect(sent).toHaveLength(2);
	});

	it("keeps whole intervals between views for events when a read is slow", async () => {
		const { made, sent, state } = reconciler();
		state.readMs = 4_000;
		made.changed();
		await pass(1_000);
		made.changed();
		state.readMs = 0;
		await pass(2 * MINUTE);
		expect(sent).toHaveLength(2);
		expect((sent[1] ?? 0) - (sent[0] ?? 0)).toBe(MINUTE);
	});

	it("waits out intervals longer than a Node timer can, instead of firing early", async () => {
		const { made, sent } = reconciler({ routineEveryMs: 30 * DAY, reconcileEveryMs: 40 * DAY });
		made.welcomed();
		await pass(0);
		made.changed();
		await pass(30 * DAY - 1);
		expect(sent).toHaveLength(1);
		await pass(1);
		expect(sent).toHaveLength(2);
		await pass(40 * DAY);
		expect(sent).toHaveLength(3);
	});

	it("tries a read that gave no view again a few times, then sends nothing and says why, once", async () => {
		const { made, reads, sent, lines, state } = reconciler();
		made.welcomed();
		await pass(0);
		const sentAt = Date.now();
		state.answer = TORN;
		made.welcomed();
		await pass(MINUTE);
		expect(reads).toHaveLength(1 + VIEW_TRIES);
		expect(sent).toHaveLength(1);
		expect(made.report).toEqual({ sentAt, triedAt: sentAt, problem: "it changed" });
		expect(lines).toEqual(["no new view of the factory for Otto: it changed"]);
		await pass(5 * MINUTE);
		expect(reads).toHaveLength(1 + 2 * VIEW_TRIES);
		expect(lines).toHaveLength(1);
		// The next backstop finds it whole.
		state.answer = { ok: true, view: VIEW };
		await pass(5 * MINUTE);
		expect(sent).toHaveLength(2);
		expect(made.report.problem).toBeNull();
	});

	it("sends the view a second try gave", async () => {
		const { made, reads, sent, state } = reconciler();
		state.answer = TORN;
		made.welcomed();
		await pass(0);
		state.answer = { ok: true, view: VIEW };
		await pass(1_000);
		expect(reads).toHaveLength(2);
		expect(sent).toHaveLength(1);
	});

	it("doesn't try again at once what would fail the same way", async () => {
		const { made, reads, state } = reconciler();
		state.answer = { ok: false, retry: false, why: "too many pages" };
		made.welcomed();
		await pass(MINUTE);
		expect(reads).toHaveLength(1);
		expect(made.report.problem).toBe("too many pages");
	});

	it("reads nothing while Otto isn't linked, says so, and sends a view with the next welcome", async () => {
		const { made, reads, sent, state } = reconciler();
		made.welcomed();
		await pass(0);
		state.online = false;
		made.changed();
		await pass(DAY);
		expect(reads).toHaveLength(1);
		expect(made.report.problem).toBe("Otto isn't linked");
		state.online = true;
		await pass(DAY);
		expect(reads).toHaveLength(1);
		made.welcomed();
		await pass(0);
		expect(sent).toHaveLength(2);
		await pass(5 * MINUTE);
		expect(sent).toHaveLength(3);
	});

	it("drops a read, and its next tries, when the link goes meanwhile", async () => {
		const { made, reads, sent, state } = reconciler();
		state.readMs = 1_000;
		made.welcomed();
		await pass(500);
		state.online = false;
		await pass(MINUTE);
		expect(reads).toHaveLength(1);
		expect(sent).toEqual([]);
		expect(made.report.problem).toBe("Otto isn't linked");
	});

	it("never sends a read from before a welcome: the welcome's own read is next", async () => {
		const views = [1, 2].map((readAt) => ({ ...VIEW, readAt }));
		const held: Array<(got: ViewRead) => void> = [];
		const signals: AbortSignal[] = [];
		const sent: FactoryView[] = [];
		const { made, lines } = reconciler({
			read: (signal) => {
				signals.push(signal);
				return new Promise((resolve) => held.push(resolve));
			},
			send: (view) => sent.push(view) > 0,
		});
		made.welcomed();
		await pass(0);
		// The link drops and is back while the read is held.
		made.welcomed();
		expect(signals[0]?.aborted).toBe(true);
		held[0]?.({ ok: true, view: views[0] as FactoryView });
		await pass(1);
		expect(sent).toEqual([]);
		expect(held).toHaveLength(2);
		held[1]?.({ ok: true, view: views[1] as FactoryView });
		await pass(0);
		expect(sent).toEqual([views[1]]);
		expect(made.report.problem).toBeNull();
		expect(lines).toEqual([]);
	});

	it("drops the tries left of a read from before a welcome", async () => {
		const { made, reads, sent, lines, state } = reconciler({ retryMs: 30_000 });
		state.answer = TORN;
		made.welcomed();
		await pass(500);
		state.answer = { ok: true, view: VIEW };
		// Between two tries: the welcome doesn't wait for the next.
		made.welcomed();
		await pass(1);
		expect(reads).toHaveLength(2);
		expect(sent).toHaveLength(1);
		await pass(MINUTE);
		expect(reads).toHaveLength(2);
		expect(lines).toEqual([]);
	});

	it("does nothing more once stopped", async () => {
		const { made, reads, sent, state } = reconciler();
		state.readMs = 1_000;
		made.welcomed();
		await pass(500);
		made.stop();
		made.welcomed();
		made.changed();
		await pass(DAY);
		expect(reads).toHaveLength(1);
		expect(sent).toEqual([]);
	});
});

describe("the event follower and the reconciler", () => {
	it("send a view after routine events and once the stream is back, and none for a judgment event", async () => {
		const fake = await startFakeFactory();
		cleanup.push(() => fake.stop());
		const factory = new Factory({ url: new URL(fake.url), token: FACTORY_TOKEN });
		const sent: FactoryView[] = [];
		const made = new Reconciler({
			read: () => factory.view(() => follower.revision),
			online: () => true,
			send: (view) => {
				sent.push(view);
				return true;
			},
			routineEveryMs: 300,
		});
		cleanup.push(() => made.stop());
		const judgments: number[] = [];
		const follower = new EventFollower({
			factory,
			state: new EventState(join(mkdtempSync(join(tmpdir(), "otto-reconcile-")), "events.json")),
			retryMinMs: 20,
			onJudgment: ({ revision }) => judgments.push(revision),
			onRoutine: () => made.changed(),
			onReopened: () => made.changed(),
		});
		cleanup.push(() => follower.stop());
		follower.start();
		await vi.waitFor(() => expect(fake.streams).toBe(1));
		// The first opening isn't a return: Otto's welcome brings that view.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(sent).toHaveLength(0);

		const FAILED = "geut-otto-8-3e8e6d10";
		setTicket(fake, FAILED, { status: "failed" });
		const judged = fake.emit("worktree_failed", FAILED);
		await vi.waitFor(() => expect(judgments).toEqual([judged]));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(sent).toHaveLength(0);

		fake.emit("card", null);
		await vi.waitFor(() => expect(sent).toHaveLength(1));

		fake.dropStreams();
		// No event follows: the stream being back is enough.
		await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5_000 });
		expect(fake.streams).toBe(1);
	});
});
