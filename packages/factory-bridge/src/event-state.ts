// What the event follower keeps on disk, apart from the journal and `credentials.json`: the last revision of the
// factory's event stream it handled, the judgment events not yet delivered, the judgments it has already made, and the
// latest time it gave Otto.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { arr, compile, int, nullable, obj, opt, type Static } from "@earendil-works/pi-schema";
import { Fingerprint, JUDGMENT_KINDS, JudgmentEvent, type JudgmentKind } from "@otto/core/protocol";

export { JUDGMENT_KINDS, type JudgmentKind };

/**
 * A judgment's identity as kept on disk and told to Otto: a SHA-256 of it, in hex. The identity is built from what the
 * factory answered (an attention item's ID), which could hold anything, so only its fingerprint is written or sent.
 */
export const fingerprint = (identity: string) => createHash("sha256").update(identity).digest("hex");

/**
 * A judgment event waiting to be delivered: the event's revision, its ticket and kind, the ticket as refetched and when,
 * the ticket's links, and the fingerprint of its identity, so a later event on the same state finds it while it waits.
 */
export type PendingJudgment = JudgmentEvent;

const EventsSchema = obj({
	revision: nullable(int({ minimum: 0 })),
	judgments: arr(JudgmentEvent),
	seen: arr(Fingerprint),
	/** The latest time on a view or judgment event of the bridge's ({@link EventState.stampedAt}). */
	stampedAt: opt(int({ minimum: 0 })),
});
const EventsFile = compile(EventsSchema);

/** How many judgment identities are kept besides the pending ones: the oldest go first. */
export const MAX_SEEN = 1000;

/** The event state can't be read or written. Its message names no path. */
export class EventStateError extends Error {}

const NAME = "OTTO_HOME/events.json";

const codeOf = (error: unknown) =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: "unknown error";

/**
 * The follower's state in `$OTTO_HOME/events.json` (mode 0600), written whole by an atomic rename. Each change is on
 * disk before it is kept in memory: a change that can't be written isn't made.
 *
 * One process owns it at a time, from reading it to its last write: it holds an OS lock on `events.json.lock` until
 * {@link close} or its end. A second owner is refused while the first holds it, so two `otto link`s never write over
 * each other's revision; a process that crashed holds nothing.
 */
export class EventState {
	readonly #file: string;
	readonly #lock: DatabaseSync;
	readonly #maxSeen: number;
	#closed = false;
	#revision: number | undefined;
	#judgments: PendingJudgment[];
	#seen: string[];
	#stampedAt: number;

	constructor(file: string, options: { maxSeen?: number } = {}) {
		this.#file = file;
		this.#maxSeen = options.maxSeen ?? MAX_SEEN;
		this.#lock = EventState.#acquire(`${file}.lock`);
		try {
			const read = EventState.#read(file);
			this.#revision = read.revision ?? undefined;
			this.#judgments = read.judgments;
			this.#seen = read.seen;
			this.#stampedAt = read.stampedAt ?? 0;
		} catch (error) {
			EventState.#release(this.#lock);
			throw error;
		}
	}

	/**
	 * Take the lock, or throw an {@link EventStateError} when another process holds it. The lock is an exclusive SQLite
	 * lock (an OS file lock) on `events.json.lock`: taking it is one atomic step, and the kernel lets it go when its
	 * process ends, however it ends. So exactly one contender wins, a crash included, and nothing is ever unlinked on
	 * the strength of an earlier look.
	 */
	static #acquire(lock: string): DatabaseSync {
		try {
			mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
			// Made owner-only before SQLite opens it (SQLite would make it 0644). It holds nothing.
			closeSync(openSync(lock, "a", 0o600));
		} catch (error) {
			throw new EventStateError(`The bridge's event state (${NAME}) can't be locked: ${codeOf(error)}`);
		}
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(lock, { timeout: 0 });
			db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
			return db;
		} catch (error) {
			try {
				db?.close();
			} catch {}
			if (isBusy(error)) {
				throw new EventStateError(
					`The bridge's event state (${NAME}) is in use by another otto link; stop it first, or wait for it to stop.`,
				);
			}
			throw new EventStateError(`The bridge's event state (${NAME}) can't be locked: ${codeOf(error)}`);
		}
	}

	static #release(db: DatabaseSync): void {
		try {
			db.close(); // ends the transaction, and lets the lock go
		} catch {}
	}

	/** Give the state up: nothing more is written, and another process may take it. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		EventState.#release(this.#lock);
	}

	/** The state on disk, refused whole when it is damaged: a wrong revision would miss or repeat events. */
	static #read(file: string): Static<typeof EventsSchema> {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if (isCode(error, "ENOENT")) return { revision: null, judgments: [], seen: [] };
			throw new EventStateError(`The bridge's event state (${NAME}) can't be read: ${codeOf(error)}`);
		}
		const fail = (why: string) => new EventStateError(`The bridge's event state (${NAME}) can't be read: ${why}`);
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw fail("it isn't JSON");
		}
		const result = EventsFile.validate(value);
		if (!result.ok) throw fail(result.errors.map((error) => `${error.path || "/"} ${error.message}`).join("; "));
		return result.value;
	}

	/** The last revision handled, or undefined before the first. */
	get revision(): number | undefined {
		return this.#revision;
	}

	/**
	 * The latest time on a view or judgment event made here, 0 before the first. Otto orders them by these times, so the
	 * next ones must be later, a restart with the clock set back in between included.
	 */
	get stampedAt(): number {
		return this.#stampedAt;
	}

	/** A view read at `at` is about to go to Otto. */
	stamped(at: number): void {
		if (at > this.#stampedAt) this.#commit(this.#revision, this.#judgments, this.#seen, at);
	}

	/** The judgment events waiting, oldest first. */
	pending(): PendingJudgment[] {
		return [...this.#judgments];
	}

	/** Whether a judgment with this identity was made already: one still waiting, or one of the latest made. */
	hasSeen(identity: string): boolean {
		const print = fingerprint(identity);
		return this.#seen.includes(print) || this.#judgments.some((judgment) => judgment.identity === print);
	}

	/** The revision handled, with nothing to keep: a routine event, or where the stream starts. */
	handled(revision: number): void {
		this.#commit(revision, this.#judgments, this.#seen);
	}

	/**
	 * Save a new judgment or confirmation. Keep the first judgment and only the latest pending confirmation per
	 * identity, so bursts on a blocker cannot grow its queue. The stream cursor rejects replays.
	 */
	judged(identity: string, judgment: Omit<PendingJudgment, "identity" | "confirmation">): PendingJudgment | undefined {
		if (judgment.revision <= (this.#revision ?? -1)) return undefined;
		const print = fingerprint(identity);
		if (this.#judgments.some((item) => item.identity === print && item.revision >= judgment.revision)) {
			this.handled(judgment.revision);
			return undefined;
		}
		const confirmation = this.hasSeen(identity);
		const pending: PendingJudgment = { identity: print, ...judgment, ...(confirmation ? { confirmation: true } : {}) };
		const queue = this.#judgments.filter((item) => !(item.identity === print && item.confirmation));
		const seen = [...this.#seen.filter((item) => item !== print), print].slice(-this.#maxSeen);
		const stampedAt = Math.max(this.#stampedAt, judgment.readAt, judgment.answeredAt ?? 0);
		this.#commit(judgment.revision, [...queue, pending], seen, stampedAt);
		return pending;
	}

	/**
	 * Otto acknowledged the judgment event at `revision`: it is delivered, and no longer kept. Its identity stays among
	 * those seen, so a later event on the same state confirms it instead of opening it again. Whether one was waiting.
	 */
	delivered(revision: number): boolean {
		const judgments = this.#judgments.filter((judgment) => judgment.revision !== revision);
		if (judgments.length === this.#judgments.length) return false;
		const gone = this.#judgments.filter((judgment) => judgment.revision === revision).map(({ identity }) => identity);
		const seen = [...this.#seen.filter((print) => !gone.includes(print)), ...gone].slice(-this.#maxSeen);
		this.#commit(this.#revision ?? revision, judgments, seen);
		return true;
	}

	/** Write the new state, then keep it. Throws an {@link EventStateError}, which names no path, and keeps the old. */
	#commit(
		revision: number | undefined,
		judgments: PendingJudgment[],
		seen: string[],
		stampedAt = this.#stampedAt,
	): void {
		if (this.#closed)
			throw new EventStateError(`The bridge's event state (${NAME}) was given up; nothing more is written.`);
		try {
			// Write a new file and rename it over the old one, so a crash never leaves half a state.
			mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
			const temporary = `${this.#file}.${process.pid}.tmp`;
			const value = { revision: revision ?? null, judgments, seen, stampedAt };
			writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
			renameSync(temporary, this.#file);
		} catch (error) {
			throw new EventStateError(`The bridge's event state (${NAME}) can't be written: ${codeOf(error)}`);
		}
		this.#revision = revision;
		this.#judgments = judgments;
		this.#seen = seen;
		this.#stampedAt = stampedAt;
	}
}

/** SQLite's `SQLITE_BUSY` (or `SQLITE_LOCKED`): another connection holds the lock. */
const isBusy = (error: unknown) =>
	typeof error === "object" && error !== null && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

const isCode = (error: unknown, code: string) =>
	typeof error === "object" && error !== null && "code" in error && error.code === code;
