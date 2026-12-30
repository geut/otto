// Keeps Otto's Factory view current. Events alone can't: some are missed (a link or a stream that was down), and a quiet
// factory sends none. So the bridge reads the factory's actual state after each of Otto's welcomes, after events (at
// most once an interval), and on a backstop timer, and sends Otto the view. This decides when; `Factory.view` reads.
//
// One read at a time: whatever asks for one meanwhile gets one more after it. Nothing is read while Otto isn't linked:
// its next welcome brings a view, and a read from before that welcome, with its tries left, is given up. A read that gives no whole, coherent view is tried again a few times, then given up
// for this time and never sent, so Otto keeps the view it has.
import type { FactoryView } from "@otto/core/protocol";
import type { ViewRead } from "./factory.ts";
import { sleep } from "./follower.ts";

export const ROUTINE_EVERY_MS = 60_000;
export const RECONCILE_EVERY_MS = 5 * 60_000;
/** How many times a view is read, at most, before it is given up for this time. */
export const VIEW_TRIES = 3;
const RETRY_MS = 1_000;
/** The longest a Node timer waits: a longer delay fires after 1 ms instead. */
const MAX_TIMER_MS = 2_147_483_647;

export type ReconcilerOptions = {
	/** One try at the Factory view, given up once `signal` aborts. Never throws. */
	readonly read: (signal: AbortSignal) => Promise<ViewRead>;
	/** Whether Otto is linked now: nothing is read or sent while it isn't. */
	readonly online: () => boolean;
	/** Send the view to Otto. Whether it went. */
	readonly send: (view: FactoryView) => boolean;
	/** A read gave no view, after all its tries, while Otto is linked: what Otto has may be out of date. */
	readonly failed?: () => void;
	/** At most one view this often for what {@link Reconciler.changed} tells. */
	readonly routineEveryMs?: number;
	/** The backstop: a view this long after the last one was read, whatever happens. */
	readonly reconcileEveryMs?: number;
	/** Between two tries of one read. */
	readonly retryMs?: number;
	readonly log?: (line: string) => void;
};

/** What `otto status` tells: when a view last went, and when one was last tried and why none went (null when it did). */
export type ReconcileReport = {
	readonly sentAt: number | null;
	readonly triedAt: number | null;
	readonly problem: string | null;
};

const NOT_LINKED = "Otto isn't linked";

export class Reconciler {
	readonly #options: ReconcilerOptions;
	readonly #routineEveryMs: number;
	readonly #reconcileEveryMs: number;
	readonly #retryMs: number;
	/** When the last read started, undefined before Otto's first welcome. */
	#lastAt: number | undefined;
	#report: ReconcileReport = { sentAt: null, triedAt: null, problem: null };
	/** What asked for a view since the last read started: a welcome (at once), or a change (an interval after the last). */
	#asked: "now" | "batched" | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** The read under way, with its tries: aborted by the next welcome, or by {@link Reconciler.stop}. */
	#reading: AbortController | undefined;
	#stopped = false;

	constructor(options: ReconcilerOptions) {
		this.#options = options;
		this.#routineEveryMs = options.routineEveryMs ?? ROUTINE_EVERY_MS;
		this.#reconcileEveryMs = options.reconcileEveryMs ?? RECONCILE_EVERY_MS;
		this.#retryMs = options.retryMs ?? RETRY_MS;
	}

	get report(): ReconcileReport {
		return this.#report;
	}

	/** Otto welcomed the bridge: whatever it missed meanwhile, it gets the factory as it is now, not as an earlier read found it. */
	welcomed(): void {
		this.#reading?.abort();
		this.#asked = "now";
		this.#schedule();
	}

	/** The factory may have changed: a routine event was handled, or the event stream is back after trouble. */
	changed(): void {
		this.#asked ??= "batched";
		this.#schedule();
	}

	stop(): void {
		this.#stopped = true;
		this.#reading?.abort();
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	/** When the next read is due, undefined when nothing asks for one. */
	#dueAt(): number | undefined {
		if (this.#asked === "now") return Date.now();
		const backstop = this.#lastAt === undefined ? undefined : this.#lastAt + this.#reconcileEveryMs;
		if (this.#asked === undefined) return backstop;
		// An interval after the last read started (so a failing factory isn't read on every event) and after the last view
		// went (so a slow read never brings two closer than that).
		const batched = Math.max(this.#lastAt ?? 0, this.#report.sentAt ?? 0) + this.#routineEveryMs;
		return Math.min(batched, backstop ?? batched);
	}

	#schedule(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const dueAt = this.#dueAt();
		if (this.#stopped || this.#reading !== undefined || dueAt === undefined) return;
		// In bounded steps, each checking the deadline again: Node's timers can't wait longer than MAX_TIMER_MS.
		const wait = Math.min(MAX_TIMER_MS, Math.max(0, dueAt - Date.now()));
		this.#timer = setTimeout(() => {
			if (Date.now() < dueAt) this.#schedule();
			else void this.#reconcile();
		}, wait);
	}

	async #reconcile(): Promise<void> {
		this.#asked = undefined;
		const triedAt = Date.now();
		if (!this.#options.online()) {
			// No timer runs from here on: the next welcome asks again.
			this.#lastAt = undefined;
			this.#report = { ...this.#report, triedAt, problem: NOT_LINKED };
			return;
		}
		const reading = new AbortController();
		this.#reading = reading;
		this.#lastAt = triedAt;
		try {
			const problem = await this.#update(reading.signal);
			// Given up: the welcome that did it asked for the next, which reports for itself.
			if (reading.signal.aborted) return;
			if (problem !== null && problem !== NOT_LINKED) this.#options.failed?.();
			// Said once, not on every try while it lasts.
			if (problem !== null && problem !== this.#report.problem) {
				this.#options.log?.(`no new view of the factory for Otto: ${problem}`);
			}
			this.#report = { sentAt: problem === null ? Date.now() : this.#report.sentAt, triedAt, problem };
		} finally {
			this.#reading = undefined;
			this.#schedule();
		}
	}

	/** Read a view, in at most {@link VIEW_TRIES} tries, and send it, unless `signal` aborts. Why none went, or null when it did. */
	async #update(signal: AbortSignal): Promise<string | null> {
		for (let tries = 1; ; tries += 1) {
			const got = await this.#options.read(signal);
			if (signal.aborted || !this.#options.online()) return NOT_LINKED;
			if (got.ok) return this.#options.send(got.view) ? null : NOT_LINKED;
			if (!got.retry || tries === VIEW_TRIES) return got.why;
			await sleep(this.#retryMs, signal);
			if (signal.aborted || !this.#options.online()) return NOT_LINKED;
		}
	}
}
