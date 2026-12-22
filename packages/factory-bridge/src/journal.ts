import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bool, compile, lit, map, num, obj, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { RequestId, RunResult, SayId } from "@otto/core/protocol";

const PendingSay = obj({ sayId: SayId, text: str({ minLength: 1 }), at: num() });
export type PendingSay = Static<typeof PendingSay>;

const runFields = { requestId: RequestId, action: str(), params: unknown(), deadline: num(), at: num() };
/** A run Otto asked for: `running` until its result is known, then `done` with it until Otto acknowledges it. */
const RunEntry = union([
	obj({ ...runFields, status: lit("running") }),
	obj({ ...runFields, status: lit("done"), result: RunResult, doneAt: num(), acked: opt(bool()) }),
]);
export type RunEntry = Static<typeof RunEntry>;
export type RunningEntry = Extract<RunEntry, { status: "running" }>;
export type DoneEntry = Extract<RunEntry, { status: "done" }>;

// `runs` is optional: a journal written before the bridge ran anything has only `says`.
const JournalFile = compile(obj({ says: map(PendingSay), runs: opt(map(RunEntry)) }));

/**
 * How long past its deadline (or its end, if later) a done run Otto acknowledged is kept, so a late `run` for it still
 * gets its result instead of a rerun.
 */
export const ACKED_RETENTION_MS = 24 * 60 * 60_000;
/** How long past its deadline a done run Otto never acknowledged is kept: Otto stopped waiting long before. */
export const UNACKED_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** The journal can't be written. Its message names no path. */
export class JournalError extends Error {}

const codeOf = (error: unknown) =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: "unknown error";

/** What a command left `running` by a bridge that stopped becomes: it is never run again, and its outcome is unknown. */
const INTERRUPTED: RunResult = {
	ok: false,
	failure: { kind: "interrupted", detail: "the bridge stopped while the command ran" },
};

/**
 * The says Otto has not answered yet, and the runs Otto asked for, kept on disk so they outlive a drop and a restart of
 * the bridge. The link sends each say again whenever it connects, and forgets it once Otto answers. A run is kept by
 * its request ID so it runs at most once: a `run` that comes again gets the kept result.
 */
export class Journal {
	readonly #file: string;
	readonly #says: Map<SayId, PendingSay>;
	readonly #runs: Map<string, RunEntry>;
	readonly #now: () => number;

	constructor(file: string, options: { now?: () => number } = {}) {
		this.#file = file;
		this.#now = options.now ?? Date.now;
		const { says, runs } = Journal.#read(file);
		this.#says = says;
		this.#runs = runs;
		// A command the bridge was running when it stopped may have done anything: it is never run again. A factory
		// action is sent again with the same idempotency key (the factory gives its first result), so it stays running.
		let changed = this.#prune();
		for (const [requestId, entry] of runs) {
			if (entry.status === "running" && entry.action === "command") {
				runs.set(requestId, { ...entry, status: "done", result: INTERRUPTED, doneAt: this.#now() });
				changed = true;
			}
		}
		if (changed) {
			try {
				this.#save();
			} catch {
				// Kept in memory; the next write saves it, and a load before then reaches the same state again.
			}
		}
	}

	/** The journal on disk, refused whole when it is damaged: a say Otto can't take would be sent again forever. */
	static #read(file: string): { says: Map<SayId, PendingSay>; runs: Map<string, RunEntry> } {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return { says: new Map(), runs: new Map() };
			throw new Error(`The bridge's journal (OTTO_HOME/journal.json) can't be read: ${codeOf(error)}`);
		}
		// Never the file's path: OTTO_HOME is the owner's to set, and could hold anything.
		const fail = (why: string) => new Error(`The bridge's journal (OTTO_HOME/journal.json) can't be read: ${why}`);
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw fail("it isn't JSON");
		}
		const result = JournalFile.validate(value);
		if (!result.ok) {
			throw fail(result.errors.map((error) => `${error.path || "/"} ${error.message}`).join("; "));
		}
		const runs = Object.entries(result.value.runs ?? {});
		if (runs.some(([key, entry]) => key !== entry.requestId)) throw fail("/runs a run is kept under another ID");
		return {
			says: new Map(Object.values(result.value.says).map((say) => [say.sayId, say])),
			runs: new Map(runs),
		};
	}

	/** Oldest first. */
	pending(): PendingSay[] {
		return [...this.#says.values()].sort((a, b) => a.at - b.at);
	}

	has(sayId: SayId): boolean {
		return this.#says.has(sayId);
	}

	/** Keep a say. Throws when it can't be written; then it isn't kept. */
	add(say: PendingSay): void {
		this.#says.set(say.sayId, say);
		try {
			this.#save();
		} catch (error) {
			this.#says.delete(say.sayId);
			throw error;
		}
	}

	remove(sayId: SayId): void {
		if (!this.#says.delete(sayId)) return;
		this.#save();
	}

	/** The run kept under `requestId`, if any. */
	run(requestId: string): RunEntry | undefined {
		return this.#runs.get(requestId);
	}

	/** The runs still running, oldest first: after a restart, only factory actions (commands become interrupted). */
	running(): RunningEntry[] {
		return [...this.#runs.values()]
			.filter((entry): entry is RunningEntry => entry.status === "running")
			.sort((a, b) => a.at - b.at);
	}

	/** Keep a new run as running, before it starts. Throws when it can't be written; then it isn't kept, and mustn't run. */
	begin(run: { requestId: string; action: string; params: unknown; deadline: number }): RunningEntry {
		const entry: RunningEntry = { ...run, at: this.#now(), status: "running" };
		this.#runs.set(run.requestId, entry);
		try {
			this.#save();
		} catch (error) {
			this.#runs.delete(run.requestId);
			throw error;
		}
		return entry;
	}

	/**
	 * Keep a run's result. Kept in memory even when it can't be written (then it throws): this process still answers a
	 * resend with it, and after a restart a command left running reports that its outcome is unknown.
	 */
	finish(requestId: string, result: RunResult): DoneEntry | undefined {
		const entry = this.#runs.get(requestId);
		if (entry === undefined) return undefined;
		const done: DoneEntry = { ...entry, status: "done", result, doneAt: this.#now() };
		this.#runs.set(requestId, done);
		this.#prune();
		this.#save();
		return done;
	}

	/** Otto took the result (or knows no such request): it is kept a while for a late resend, then forgotten. */
	ack(requestId: string): void {
		const entry = this.#runs.get(requestId);
		if (entry?.status !== "done" || entry.acked) return;
		this.#runs.set(requestId, { ...entry, acked: true });
		this.#prune();
		this.#save();
	}

	/** Forget done runs past their retention, so the file stays small. Whether any was forgotten. */
	#prune(): boolean {
		const now = this.#now();
		let pruned = false;
		for (const [requestId, entry] of this.#runs) {
			if (entry.status !== "done") continue;
			// Never before its deadline: until then Otto may still send the same run, and it must not run again.
			const expired = entry.acked
				? Math.max(entry.deadline, entry.doneAt) + ACKED_RETENTION_MS < now
				: Math.max(entry.deadline, entry.doneAt) + UNACKED_RETENTION_MS < now;
			if (expired) {
				this.#runs.delete(requestId);
				pruned = true;
			}
		}
		return pruned;
	}

	/** Throws a {@link JournalError}, which names no path. */
	#save(): void {
		try {
			// Write a new file and rename it over the old one, so a crash never leaves half a journal.
			mkdirSync(dirname(this.#file), { recursive: true });
			const temporary = `${this.#file}.${process.pid}.tmp`;
			const says = Object.fromEntries(this.#says);
			const runs = Object.fromEntries(this.#runs);
			writeFileSync(temporary, `${JSON.stringify({ says, runs }, null, 2)}\n`, { mode: 0o600 });
			renameSync(temporary, this.#file);
		} catch (error) {
			throw new JournalError(`The bridge's journal (OTTO_HOME/journal.json) can't be written: ${codeOf(error)}`);
		}
	}
}
