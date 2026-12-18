// Routine events don't wake Otto's model: they only keep its Snapshot of the factory's status fresh. The bridge batches
// them here. After a routine event it reads the factory's status and sends it to Otto, at most once an interval (a
// minute by default); events inside the interval collapse into the next update. Nothing is sent without an event, while
// Otto can't be reached, or when the read fails: the next routine event tries again.
import type { ReadResult, StatusData } from "@otto/core/protocol";

export const ROUTINE_EVERY_MS = 60_000;
/** The longest a Node timer waits: a longer delay fires after 1 ms instead. */
const MAX_TIMER_MS = 2_147_483_647;

export type RoutineOptions = {
	/** The `status` read. Never throws. */
	readonly read: () => Promise<ReadResult>;
	/** Whether Otto is linked now: nothing is read or sent while it isn't. */
	readonly online: () => boolean;
	/** Send the status to Otto. Whether it went. */
	readonly send: (data: StatusData) => boolean;
	/** At most one update this often. */
	readonly everyMs?: number;
	readonly log?: (line: string) => void;
};

/** Batches routine events into Snapshot updates for Otto. */
export class RoutineUpdates {
	readonly #options: RoutineOptions;
	readonly #everyMs: number;
	/** When the last update started (its read), so the next waits a whole interval from it. */
	#lastAt: number | undefined;
	/** When the last update was sent to Otto, for `otto status`. */
	#sentAt: number | undefined;
	/** A routine event came since the last update. */
	#due = false;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#sending = false;
	#stopped = false;

	constructor(options: RoutineOptions) {
		this.#options = options;
		this.#everyMs = options.everyMs ?? ROUTINE_EVERY_MS;
	}

	/** When the last Snapshot update was sent to Otto (epoch milliseconds), if any was. */
	get sentAt(): number | undefined {
		return this.#sentAt;
	}

	/** A routine event was handled. */
	routine(): void {
		if (this.#stopped) return;
		this.#due = true;
		this.#schedule();
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	/**
	 * When the next update may start: an interval after the last read started (so a failing factory isn't read on every
	 * event) and an interval after the last update was sent (so a slow read never brings two sends closer than that).
	 */
	#nextAt(): number {
		return Math.max((this.#lastAt ?? -Infinity) + this.#everyMs, (this.#sentAt ?? -Infinity) + this.#everyMs);
	}

	#schedule(): void {
		if (this.#timer !== undefined || this.#sending || !this.#due) return;
		// In bounded steps, each checking the deadline again: Node's timers can't wait longer than MAX_TIMER_MS.
		const wait = Math.min(MAX_TIMER_MS, Math.max(0, this.#nextAt() - Date.now()));
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (Date.now() < this.#nextAt()) this.#schedule();
			else void this.#update();
		}, wait);
	}

	async #update(): Promise<void> {
		if (this.#stopped) return;
		this.#due = false;
		// Offline: the events so far are dropped, and the next one after the link is back sends an update.
		if (!this.#options.online()) return;
		this.#sending = true;
		this.#lastAt = Date.now();
		try {
			const result = await this.#options.read();
			if (this.#stopped) return;
			if (!result.ok) {
				this.#options.log?.(`can't read the factory's status for Otto's Snapshot (${result.failure.kind})`);
				return;
			}
			if (this.#options.online() && this.#options.send(result.data as StatusData)) this.#sentAt = Date.now();
		} finally {
			this.#sending = false;
			// Events that came during the read go in the next update, an interval later.
			this.#schedule();
		}
	}
}
