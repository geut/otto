// The owner's edits of Otto's Character in Settings, without the page: what Otto stores, what the owner changed, and
// what became of the last save. A save carries only what the owner changed, so a `/character` said meanwhile keeps the
// rest. Edits stay until Otto confirms them or the owner discards them. Otto alone judges a value.
import type { CharacterChange, CharacterOutcome, CharacterRead, CharacterSettings } from "@otto/core/character";

export const DIALS = ["humor", "honesty", "initiative"] as const;
export type Dial = (typeof DIALS)[number];
export const FIELDS = ["name", "description", ...DIALS] as const;
export type Field = (typeof FIELDS)[number];

const LABELS: Readonly<Record<Field, string>> = {
	name: "Name",
	description: "Description",
	humor: "Humor",
	honesty: "Honesty",
	initiative: "Initiative",
};

/**
 * What became of the last save: on its way, confirmed (`newer`: the owner changed more meanwhile), refused by Otto, never
 * sent, or sent without Otto's word; or, once the owner goes on after it, nothing to say.
 */
type Status =
	| { readonly kind: "idle" | "saving" | "unchanged" | "refused" }
	| { readonly kind: "saved"; readonly newer: boolean }
	| { readonly kind: "not_sent" | "unconfirmed"; readonly why: string };

const IDLE: Status = { kind: "idle" };

export class CharacterForm {
	#stored: CharacterSettings;
	#draft: CharacterSettings;
	readonly #bands: CharacterRead["bands"];
	/** Sent in a save Otto didn't confirm: Otto may hold these or not, so the next save carries them whatever they are now. */
	readonly #doubtful = new Set<Field>();
	readonly #problems = new Map<Field, string>();
	/** The draft as the save on its way took it. */
	#sent: { readonly draft: CharacterSettings; readonly fields: readonly Field[] } | undefined;
	#status: Status = IDLE;

	constructor({ settings, bands }: CharacterRead) {
		this.#stored = settings;
		this.#draft = settings;
		this.#bands = bands;
	}

	/** What the form shows: what Otto stores, under the owner's edits. */
	get values(): Readonly<CharacterSettings> {
		return this.#draft;
	}

	get saving(): boolean {
		return this.#sent !== undefined;
	}

	/** Whether it holds changes that Otto hasn't confirmed. */
	get unsaved(): boolean {
		return this.#changed().length > 0;
	}

	/** Whether the last save failed, so that saving is trying again. */
	get failed(): boolean {
		return this.#status.kind === "not_sent" || this.#status.kind === "unconfirmed";
	}

	/** Why Otto refused `field` in the last save; undefined once it is changed. */
	problem(field: Field): string | undefined {
		return this.#problems.get(field);
	}

	/** What the band of `dial`'s value means. */
	explanation(dial: Dial): string {
		const value = this.#draft[dial];
		return this.#bands[dial].find(({ from, to }) => from <= value && value <= to)?.text ?? "";
	}

	/** What to say of the last save, in words for the owner. */
	get text(): string {
		const status = this.#status;
		switch (status.kind) {
			case "idle":
				return "";
			case "saving":
				return "Saving…";
			case "saved":
				return status.newer ? "Saved, but not what you changed since." : "Saved.";
			case "unchanged":
				return "Nothing to save: nothing changed.";
			case "refused":
				return `Not saved. Check ${[...this.#problems.keys()].map((field) => LABELS[field]).join(", ")}.`;
			case "not_sent":
				return `Not saved: ${status.why}. Your changes are still here.`;
			case "unconfirmed":
				return `Not confirmed: ${status.why}. Your changes are still here, and safe to save again.`;
			default: {
				const _exhaustive: never = status;
				return _exhaustive;
			}
		}
	}

	/** Takes what Otto stores now; the owner's edits stay over it. Not while a save is on its way. */
	reload({ settings }: CharacterRead): void {
		const changed = new Set(this.#changed());
		for (const field of FIELDS) if (!changed.has(field)) this.#take(field, settings[field]);
		this.#stored = settings;
		this.#doubtful.clear();
		for (const field of [...this.#problems.keys()]) if (!this.#changed().includes(field)) this.#problems.delete(field);
		// A failed save still matters while it leaves edits to save; what else an earlier save came to doesn't.
		if (this.#problems.size === 0 && !(this.failed && this.unsaved)) this.#status = IDLE;
	}

	edit(field: Field, value: string | number): void {
		this.#take(field, value);
		const refused = this.#problems.delete(field);
		const { kind } = this.#status;
		if (kind === "saved" || kind === "unchanged" || (refused && this.#problems.size === 0)) this.#status = IDLE;
	}

	/** Begins a save: what to send, or undefined when one is on its way or nothing changed. */
	begin(): CharacterChange | undefined {
		if (this.saving) return undefined;
		const fields = this.#changed();
		this.#problems.clear();
		if (fields.length === 0) {
			this.#status = { kind: "unchanged" };
			return undefined;
		}
		this.#sent = { draft: this.#draft, fields };
		this.#status = { kind: "saving" };
		return Object.fromEntries(fields.map((field) => [field, this.#draft[field]]));
	}

	/** Otto said what the save came to. */
	settled(outcome: CharacterOutcome): void {
		const sent = this.#sent;
		if (sent === undefined) return;
		this.#sent = undefined;
		const untouched = (field: Field) => this.#draft[field] === sent.draft[field];
		if (outcome.result === "invalid") {
			for (const { field, problem } of outcome.problems) if (untouched(field)) this.#problems.set(field, problem);
			this.#status = this.#problems.size === 0 ? IDLE : { kind: "refused" };
			return;
		}
		const newer = FIELDS.some((field) => !untouched(field));
		for (const field of FIELDS) if (untouched(field)) this.#take(field, outcome.settings[field]);
		this.#stored = outcome.settings;
		this.#doubtful.clear();
		this.#status = { kind: "saved", newer };
	}

	/** The save never left the phone, or Otto didn't say what it came to. */
	lost(outcome: "not_sent" | "unconfirmed", why: string): void {
		if (this.#sent === undefined) return;
		if (outcome === "unconfirmed") for (const field of this.#sent.fields) this.#doubtful.add(field);
		this.#sent = undefined;
		this.#status = { kind: outcome, why };
	}

	#changed(): Field[] {
		return FIELDS.filter((field) => this.#draft[field] !== this.#stored[field] || this.#doubtful.has(field));
	}

	#take(field: Field, value: string | number): void {
		this.#draft = { ...this.#draft, [field]: value };
	}
}
