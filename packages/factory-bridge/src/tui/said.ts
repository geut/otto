// The TUI's lines waiting for their answer. A say resolves once Otto took the line, not once it answered, so a drop
// after that would otherwise hide the line's fate: the TUI tracks each line until its answer is in the Conversation,
// and a line still waiting when Otto can't be reached has failed. Pure, so it is tested without a terminal.
//
// Each say is its own submission, matched to its own entry: in the order they were said (the Harness places lines in
// that order), each takes the first owner line with its text that no earlier submission took and that wasn't in the
// Conversation when it was said. Two identical lines said at once take two entries, so each has its own answer.

type Line = { readonly id: string; readonly who: "owner" | "otto"; readonly text: string };
type Submission = {
	readonly text: string;
	readonly known: ReadonlySet<string>;
	/** Otto took it (its say resolved): only then can a drop cut its answer off. */
	took: boolean;
	/** The id of its line in the Conversation, once there. */
	entry?: string;
};

/** A submission's identity, from `saying`. */
export type SubmissionId = number;

export class SaidLines {
	readonly #waiting = new Map<SubmissionId, Submission>();
	/** Entries a submission took: never taken again, also after that submission was answered. */
	readonly #taken = new Set<string>();
	#next = 0;

	/** `text` is being said now, with `entries` as the TUI sees them: a new submission, in the order said. */
	saying(text: string, entries: readonly Line[]): SubmissionId {
		const id = this.#next++;
		this.#waiting.set(id, { text, known: new Set(entries.map((line) => line.id)), took: false });
		return id;
	}

	/** Otto took submission `id` (its say resolved). */
	took(id: SubmissionId): void {
		const submission = this.#waiting.get(id);
		if (submission !== undefined) submission.took = true;
	}

	/** Submission `id`'s say rejected: it was not said, and is shown as such by its caller. */
	refused(id: SubmissionId): void {
		this.#waiting.delete(id);
	}

	/**
	 * The view changed: submissions answered in `entries` are done. While Otto can't be reached (`reach` other than
	 * `up`), every submission Otto took that is still unanswered has failed: their texts are returned, oldest first,
	 * and they are no longer tracked.
	 */
	update(entries: readonly Line[], reach: "connecting" | "up" | "down" | undefined): string[] {
		for (const [id, submission] of this.#waiting) {
			if (submission.entry === undefined) {
				const line = entries.find(
					(entry) =>
						entry.who === "owner" &&
						entry.text === submission.text &&
						!submission.known.has(entry.id) &&
						!this.#taken.has(entry.id),
				);
				if (line !== undefined) {
					submission.entry = line.id;
					this.#taken.add(line.id);
				}
			}
			const at = submission.entry === undefined ? -1 : entries.findIndex((entry) => entry.id === submission.entry);
			if (at >= 0 && entries.slice(at + 1).some((entry) => entry.who === "otto")) this.#waiting.delete(id);
		}
		if (reach === "up") return [];
		const failed: string[] = [];
		for (const [id, submission] of this.#waiting) {
			if (!submission.took) continue; // its say rejects, and its caller says so
			failed.push(submission.text);
			this.#waiting.delete(id);
		}
		return failed;
	}
}
