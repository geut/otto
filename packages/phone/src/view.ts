// What the phone shows, decided without a page: each line's parts (a judgment event's headline and a Snapshot label kept
// with their line), and the lines the owner said from the phone until they are in the Conversation, or failed. Pure,
// so Node's unit tests run it.
import {
	JUDGMENT_HEADLINE,
	literal,
	NEEDS_YOU_HEADLINE,
	type RunningTool,
	SNAPSHOT_LABEL,
} from "@otto/core/conversation";
import { type BodyPart, linkParts } from "./links.ts";

export type Line = { readonly id: string; readonly who: "owner" | "otto"; readonly text: string };

/**
 * A line as the phone draws it: `heads` are the lines shown above its text, apart from it (a judgment event's headline,
 * then the Snapshot label saying what isn't live and how old it is); `body` is the rest.
 */
export type LineView = {
	readonly id: string;
	readonly who: "owner" | "otto";
	readonly heads: readonly { readonly kind: "headline" | "label"; readonly text: string }[];
	readonly body: string;
};

/** The characters that set the direction of the text around them, and so can show it in another order than it has. */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A character as its JSON escape, such as `\u202e`. */
export const escaped = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** `text` as the page shows what Otto or its model wrote: control characters visible, and bidi controls as escapes. */
export const visible = (text: string) => literal(text).replace(BIDI_CONTROLS, escaped);

/** A line's parts, Otto's with control characters visible (`visible`). Only Otto's lines have heads: an owner's line that looks like one is just text. */
export function lineView(line: Line): LineView {
	const plain: LineView = { id: line.id, who: line.who, heads: [], body: line.text };
	if (line.who !== "otto") return plain;
	const text = visible(line.text);
	const rows = text.split("\n");
	const [first = "", second = ""] = rows;
	if (JUDGMENT_HEADLINE.test(first)) {
		const labelled = SNAPSHOT_LABEL.test(second);
		return {
			...plain,
			heads: labelled
				? [
						{ kind: "headline", text: first },
						{ kind: "label", text: second },
					]
				: [{ kind: "headline", text: first }],
			body: rows.slice(labelled ? 2 : 1).join("\n"),
		};
	}
	if (SNAPSHOT_LABEL.test(first)) {
		return { ...plain, heads: [{ kind: "label", text: first }], body: rows.slice(1).join("\n") };
	}
	return { ...plain, body: text };
}

/**
 * The parts of a line's body: its text and, in Otto's lines, its links. A Needs you quotes a model's words as data, so
 * it is only text, as an owner's line is. `writing`: Otto is still writing the line.
 */
export function bodyParts({ who, body }: LineView, writing = false): readonly BodyPart[] {
	const [first = ""] = body.split("\n", 1);
	return who === "otto" && !NEEDS_YOU_HEADLINE.test(first) ? linkParts(body, writing) : [{ text: body }];
}

/**
 * The running tools as the phone draws them, below the answer, only while Otto answers: each one's title, and its
 * output as text with its control characters (a terminal's escapes) visible.
 */
export function toolViews(state: {
	readonly answering: boolean;
	readonly runningTools: readonly RunningTool[];
}): { readonly title: string; readonly output: string }[] {
	if (!state.answering) return [];
	return state.runningTools.map(({ name, output }) => ({ title: `Running ${name}`, output: literal(output) }));
}

/**
 * What became of a line said from the phone, while the owner must still see it below the Conversation:
 * - `sending`: waiting for Otto's answer, and not in the Conversation yet;
 * - `not_sent`: it never left the phone (Otto couldn't be reached): sending it again is safe;
 * - `unanswered`: Otto took it and didn't answer it: sending it again says it once more, as a new line;
 * - `unconfirmed`: it went out, but the link dropped before Otto's answer to it. Otto may have taken it (even if it
 *   isn't in the Conversation yet: a line said while Otto answers waits there until then) and may still answer it, so
 *   sending it again could say it twice.
 */
export type SayState = "sending" | "not_sent" | "unanswered" | "unconfirmed";

export type Said = {
	readonly id: number;
	readonly text: string;
	readonly state: SayState;
	/** Why it failed. */
	readonly error?: string;
};

type Entry = {
	readonly text: string;
	state: SayState;
	error?: string;
	/** The Conversation's line ids when it was said: its own line is a newer one. */
	readonly known: ReadonlySet<string>;
	/** The id of its own line in the Conversation, once there. */
	line?: string;
};

/**
 * The lines said from the phone whose say hasn't settled, or failed. Each say waits for Otto's answer to that exact
 * submission. While it waits, its line shows here until the Harness places it in the Conversation (after the answer in
 * progress), then in the Conversation alone. Answered, it leaves. Failed, it stays with why until dismissed or sent
 * again: not sent, unanswered, or unconfirmed (see `SayState`).
 */
export class Outbox {
	readonly #said = new Map<number, Entry>();
	/** Conversation lines a said line was matched to: never matched again. */
	readonly #taken = new Set<string>();
	#next = 0;

	/** `text` is being said now, with `entries` the Conversation's lines as the phone has them. */
	saying(text: string, entries: readonly Line[]): number {
		const id = this.#next++;
		this.#said.set(id, { text, state: "sending", known: new Set(entries.map((line) => line.id)) });
		return id;
	}

	/** Otto answered line `id`: it is done. */
	answered(id: number): void {
		this.#said.delete(id);
	}

	/**
	 * Line `id`'s say failed with `error`: `outcome` is what the phone knows of it (`PhoneLink.say`'s `SayFailure`). A line
	 * in the Conversation already is never taken for unsent, and a dropped link leaves it unconfirmed even then: Otto may
	 * still answer it.
	 */
	failed(id: number, error: string, outcome: "not_sent" | "unanswered" | "unconfirmed"): void {
		const entry = this.#said.get(id);
		if (entry === undefined || entry.state !== "sending") return;
		entry.state = outcome === "not_sent" && entry.line !== undefined ? "unconfirmed" : outcome;
		entry.error = error;
	}

	/** Whether sending line `id` again is safe: only when Otto never took it, or took it and refused to answer. */
	static canSendAgain(state: SayState): boolean {
		return state === "not_sent" || state === "unanswered";
	}

	/** Forget line `id` (a failed one dismissed, or sent again as a new one); returns its text. */
	remove(id: number): string | undefined {
		const text = this.#said.get(id)?.text;
		this.#said.delete(id);
		return text;
	}

	/**
	 * The Conversation changed: each line still being said, in the order said, takes the first newer owner line with its
	 * text that no earlier said line took.
	 */
	sync(entries: readonly Line[]): void {
		for (const entry of this.#said.values()) {
			// A line that never left the phone can't be in the Conversation.
			if (entry.line !== undefined || entry.state === "not_sent") continue;
			const line = entries.find(
				(candidate) =>
					candidate.who === "owner" &&
					candidate.text === entry.text &&
					!entry.known.has(candidate.id) &&
					!this.#taken.has(candidate.id),
			);
			if (line === undefined) continue;
			entry.line = line.id;
			this.#taken.add(line.id);
		}
	}

	/**
	 * What to show below the Conversation, oldest first: lines being said that aren't in the Conversation yet, and every
	 * failed one.
	 */
	get said(): readonly Said[] {
		return [...this.#said]
			.filter(([, entry]) => entry.state !== "sending" || entry.line === undefined)
			.map(([id, { text, state, error }]) => (error === undefined ? { id, text, state } : { id, text, state, error }));
	}
}
