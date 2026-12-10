import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type PendingSay = { readonly sayId: string; readonly text: string; readonly at: number };

/**
 * The says Otto has not answered yet, kept on disk so they outlive a drop and a restart of the bridge. The link sends
 * each one again whenever it connects, and forgets it once Otto answers.
 */
export class Journal {
	readonly #file: string;
	#says: Record<string, PendingSay>;

	constructor(file: string) {
		this.#file = file;
		this.#says = Journal.#read(file);
	}

	static #read(file: string): Record<string, PendingSay> {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as { says?: Record<string, PendingSay> };
			return parsed.says ?? {};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(`The bridge's journal at ${file} can't be read: ${(error as Error).message}`);
		}
	}

	/** Oldest first. */
	pending(): PendingSay[] {
		return Object.values(this.#says).sort((a, b) => a.at - b.at);
	}

	has(sayId: string): boolean {
		return sayId in this.#says;
	}

	add(say: PendingSay): void {
		this.#says[say.sayId] = say;
		this.#save();
	}

	remove(sayId: string): void {
		if (!(sayId in this.#says)) return;
		delete this.#says[sayId];
		this.#save();
	}

	#save(): void {
		// Write a new file and rename it over the old one, so a crash never leaves half a journal.
		mkdirSync(dirname(this.#file), { recursive: true });
		const temporary = `${this.#file}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify({ says: this.#says }, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporary, this.#file);
	}
}
