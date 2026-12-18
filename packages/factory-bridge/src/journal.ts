import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compile, map, num, obj, type Static, str } from "@earendil-works/pi-schema";
import { SayId } from "@otto/core/protocol";

const PendingSay = obj({ sayId: SayId, text: str({ minLength: 1 }), at: num() });
export type PendingSay = Static<typeof PendingSay>;

const JournalFile = compile(obj({ says: map(PendingSay) }));

/** The journal can't be written. Its message names no path. */
export class JournalError extends Error {}

const codeOf = (error: unknown) =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: "unknown error";

/**
 * The says Otto has not answered yet, kept on disk so they outlive a drop and a restart of the bridge. The link sends
 * each one again whenever it connects, and forgets it once Otto answers.
 */
export class Journal {
	readonly #file: string;
	readonly #says: Map<SayId, PendingSay>;

	constructor(file: string) {
		this.#file = file;
		this.#says = Journal.#read(file);
	}

	/** The journal on disk, refused whole when it is damaged: a say Otto can't take would be sent again forever. */
	static #read(file: string): Map<SayId, PendingSay> {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map();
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
		return new Map(Object.values(result.value.says).map((say) => [say.sayId, say]));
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

	/** Throws a {@link JournalError}, which names no path. */
	#save(): void {
		try {
			// Write a new file and rename it over the old one, so a crash never leaves half a journal.
			mkdirSync(dirname(this.#file), { recursive: true });
			const temporary = `${this.#file}.${process.pid}.tmp`;
			const says = Object.fromEntries(this.#says);
			writeFileSync(temporary, `${JSON.stringify({ says }, null, 2)}\n`, { mode: 0o600 });
			renameSync(temporary, this.#file);
		} catch (error) {
			throw new JournalError(`The bridge's journal (OTTO_HOME/journal.json) can't be written: ${codeOf(error)}`);
		}
	}
}
