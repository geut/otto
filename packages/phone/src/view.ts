// What the phone shows, decided without a page: each line's parts (a judgment event's headline and a Snapshot label kept
// with their line), and the lines the owner said from the phone until they are in the Conversation, or failed. Pure,
// so Node's unit tests run it.
import {
	JUDGMENT_HEADLINE,
	type LineImage,
	literal,
	NEEDS_YOU_HEADLINE,
	type RunningTool,
	SNAPSHOT_LABEL,
} from "@otto/core/conversation";
import type { AttachedImage } from "./image.ts";
import { type BodyPart, linkParts } from "./links.ts";

export type Line = {
	readonly id: string;
	readonly who: "owner" | "otto";
	readonly text: string;
	/** Whether it carries an image. `images` describes the image, and may come after the line. */
	readonly image?: boolean;
	/** When it was recorded (ms since the epoch, Otto's clock); none when no time was recorded with it. */
	readonly at?: number;
};

/**
 * A line as the phone draws it: `heads` are the lines shown above its text, apart from it (a judgment event's headline,
 * then the Snapshot label saying what isn't live and how old it is); `body` is the rest. `image` is the image an owner's
 * line carries, shown above its text. `at` is when it was recorded, if known.
 */
export type LineView = {
	readonly id: string;
	readonly who: "owner" | "otto";
	readonly heads: readonly { readonly kind: "headline" | "label"; readonly text: string }[];
	readonly body: string;
	readonly image?: LineImage;
	readonly at?: number;
};

/** The characters that set the direction of the text around them, and so can show it in another order than it has. */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A character as its JSON escape, such as `\u202e`. */
export const escaped = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** `text` as the page shows what Otto or its model wrote: control characters visible, and bidi controls as escapes. */
export const visible = (text: string) => literal(text).replace(BIDI_CONTROLS, escaped);

/** A line's parts, Otto's with control characters visible (`visible`). Only Otto's lines have heads: an owner's line that looks like one is just text. So is one that looks like it had an image: only Otto's `images` say so (`image`). */
export function lineView(line: Line, image?: LineImage): LineView {
	const plain: LineView = {
		id: line.id,
		who: line.who,
		heads: [],
		body: line.text,
		...(line.at === undefined ? {} : { at: line.at }),
	};
	if (line.who !== "otto") return image === undefined ? plain : { ...plain, image };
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
 *
 * An image said (#69) goes under a request ID, so an `unconfirmed` one is safe to send again: Otto never takes it twice.
 * Otto may also refuse it:
 * - `refused`: Otto doesn't take this image, and wouldn't if it were sent again;
 * - `model_cannot_see`: Otto's model can't look at images: sending it again is worth it once the model changed.
 */
export type SayState = "sending" | "not_sent" | "unanswered" | "unconfirmed" | "refused" | "model_cannot_see";

export type Said<Image extends AttachedImage = AttachedImage> = {
	readonly id: number;
	readonly text: string;
	/** The image it carries, if any; its text is then the note, empty without one. */
	readonly image?: Image;
	readonly state: SayState;
	/** Why it failed. */
	readonly error?: string;
};

type Entry<Image> = {
	readonly text: string;
	readonly image?: Image;
	/** The request ID an image is sent under. */
	requestId?: string;
	state: SayState;
	error?: string;
	/** Whether an earlier send of this image was left unconfirmed: Otto may have it, whatever became of a later one. */
	maybeTaken?: boolean;
	/** Whether Otto said it took the image. */
	taken?: boolean;
	/** The Conversation's line ids when a line of text was said: its own line is a newer one. */
	readonly known: ReadonlySet<string>;
	/** The id of its own line in the Conversation, once there. */
	line?: string;
};

/**
 * The lines said from the phone whose say hasn't settled, or failed. Each say waits for Otto's answer to that exact
 * submission. While it waits, its line shows here until the Harness places it in the Conversation (after the answer in
 * progress), then in the Conversation alone. Answered, it leaves. Failed, it stays with why until dismissed or sent
 * again (see `SayState`). An image's say waits only until Otto took it: its line leaves once it is in the Conversation.
 */
export class Outbox<Image extends AttachedImage = AttachedImage> {
	readonly #said = new Map<number, Entry<Image>>();
	/** Conversation lines a said line was matched to: never matched again. */
	readonly #taken = new Set<string>();
	#next = 0;

	/** `text` is being said now, with `entries` the Conversation's lines as the phone has them. */
	saying(text: string, entries: readonly Line[]): number {
		return this.#add({ text, state: "sending", known: new Set(entries.map((line) => line.id)) });
	}

	/** `image` is being said now, with the owner's `note`, under `requestId`. */
	sayingImage(image: Image, note: string, requestId: string): number {
		return this.#add({ text: note, image, requestId, state: "sending", known: new Set() });
	}

	#add(entry: Entry<Image>): number {
		const id = this.#next++;
		this.#said.set(id, entry);
		return id;
	}

	/** Otto answered line `id`: it is done. */
	answered(id: number): void {
		this.#said.delete(id);
	}

	/** Otto took the image `id`: it is done once its line is in the Conversation (see `sync`). */
	took(id: number): void {
		const entry = this.#said.get(id);
		if (entry !== undefined) entry.taken = true;
	}

	/**
	 * Line `id`'s say failed with `error`: `outcome` is what the phone knows of it (`PhoneLink.say`'s `SayFailure`, or
	 * Otto's refusal of an image). A line in the Conversation already is never taken for unsent, and a dropped link leaves
	 * it unconfirmed even then: Otto may still answer it.
	 */
	failed(id: number, error: string, outcome: Exclude<SayState, "sending">): void {
		const entry = this.#said.get(id);
		if (entry === undefined || entry.state !== "sending") return;
		const maybeTaken = entry.line !== undefined || entry.maybeTaken === true;
		entry.state = outcome === "not_sent" && maybeTaken ? "unconfirmed" : outcome;
		entry.maybeTaken = entry.state === "unconfirmed";
		entry.error = error;
	}

	/**
	 * Whether sending a line in this state again is offered. A line of text: only when Otto never took it, or took it and
	 * refused to answer. An image: unless Otto would refuse it again.
	 */
	static canSendAgain(state: SayState, image = false): boolean {
		return state === "not_sent" || state === (image ? "unconfirmed" : "unanswered") || state === "model_cannot_see";
	}

	/** Forget line `id` (a failed one dismissed, or sent again as a new one); returns its text. */
	remove(id: number): string | undefined {
		const text = this.#said.get(id)?.text;
		this.#said.delete(id);
		return text;
	}

	/**
	 * The failed image `id` is being said again; returns what to send, and under which request ID. It is the same ID,
	 * unless Otto refused the image: Otto keeps its first word on an ID, so another try takes a new one.
	 */
	sayingAgain(id: number): { image: Image; note: string; requestId: string } | undefined {
		const entry = this.#said.get(id);
		if (entry?.image === undefined || entry.requestId === undefined) return undefined;
		if (!Outbox.canSendAgain(entry.state, true)) return undefined;
		if (entry.state === "model_cannot_see") entry.requestId = crypto.randomUUID();
		entry.state = "sending";
		delete entry.error;
		return { image: entry.image, note: entry.text, requestId: entry.requestId };
	}

	/**
	 * The Conversation changed: each line of text still being said, in the order said, takes the first newer owner line
	 * with its text that no earlier said line took. `images` are the lines that carry an image, each with the request ID
	 * it was said under: an image said takes the line of its own request, and nothing else, as another image may have the
	 * same note or none too. They may come after `entries`, so a line of text goes by the line's own `image` flag. An
	 * image Otto took leaves once its line is there, or once Otto isn't `answering`: no line
	 * waits then (its own may be older than the lines the phone has).
	 */
	sync(entries: readonly Line[], images: ReadonlyMap<string, string> = new Map(), answering = false): void {
		for (const [id, entry] of this.#said) {
			// A line that never left the phone can't be in the Conversation.
			if (entry.line === undefined && entry.state !== "not_sent") {
				const line = entries.find((candidate) =>
					entry.image !== undefined
						? images.get(candidate.id) === entry.requestId
						: candidate.who === "owner" &&
							candidate.text === entry.text &&
							candidate.image !== true &&
							!entry.known.has(candidate.id) &&
							!this.#taken.has(candidate.id),
				);
				if (line !== undefined) {
					entry.line = line.id;
					this.#taken.add(line.id);
				}
			}
			if (entry.taken && (entry.line !== undefined || !answering)) this.#said.delete(id);
		}
	}

	/**
	 * What to show below the Conversation, oldest first: lines being said that aren't in the Conversation yet, and every
	 * failed one.
	 */
	get said(): readonly Said<Image>[] {
		return [...this.#said]
			.filter(([, entry]) => entry.state !== "sending" || entry.line === undefined)
			.map(([id, { text, image, state, error }]) => ({
				id,
				text,
				state,
				...(image === undefined ? {} : { image }),
				...(error === undefined ? {} : { error }),
			}));
	}
}
