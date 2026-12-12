import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compile, map, num, obj, type Static, str } from "@earendil-works/pi-schema";
import { SayId } from "@otto/core/protocol";

const PendingSay = obj({ sayId: SayId, text: str({ minLength: 1 }), at: num() });
export type PendingSay = Static<typeof PendingSay>;

const JournalFile = compile(obj({ says: map(PendingSay) }));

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
			throw error;
		}
		const fail = (why: string) => new Error(`The bridge's journal at ${file} can't be read: ${why}`);
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch (error) {
			throw fail(error instanceof Error ? error.message : String(error));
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

	add(say: PendingSay): void {
		this.#says.set(say.sayId, say);
		this.#save();
	}

	remove(sayId: SayId): void {
		if (!this.#says.delete(sayId)) return;
		this.#save();
	}

	#save(): void {
		// Write a new file and rename it over the old one, so a crash never leaves half a journal.
		mkdirSync(dirname(this.#file), { recursive: true });
		const temporary = `${this.#file}.${process.pid}.tmp`;
		const says = Object.fromEntries(this.#says);
		writeFileSync(temporary, `${JSON.stringify({ says }, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporary, this.#file);
	}
}
