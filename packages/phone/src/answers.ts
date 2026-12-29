// The controls on a Needs you's line, decided without a page: what each shows (open, an answer on its way, answered,
// answered elsewhere, or not confirmed), from Otto's open items and lines and the answers given on this page. Pure, so
// Node's unit tests run it; `controls.ts` draws it.
import {
	type AnswerOutcome,
	COMMAND_REPLY_ID_SUFFIX,
	type RecordedAnswer,
	readNeedsYouAnswered,
} from "@otto/core/conversation";
import type { OpenNeedsYou } from "./client.ts";
import { isLineOf, needsYouLineId } from "./deeplink.ts";
import { escaped, type Line } from "./view.ts";

/** One answer the owner picks: what goes to Otto (an option's number or their own words), and how the page names it. */
export type Choice = { readonly answer: string; readonly label: string };

/** What became of the last answer given on this page to one Needs you. `item` is the Needs you as it was answered. */
type Attempt =
	| {
			readonly kind: "sending";
			readonly item: OpenNeedsYou;
			readonly choice: Choice;
			/** The answer before this one, when Otto never confirmed it. */
			readonly unsure?: Unconfirmed;
	  }
	| Unconfirmed
	/** Nothing was recorded: it never left the phone, or Otto refused it. */
	| { readonly kind: "refused"; readonly why: string }
	| { readonly kind: "answered"; readonly answer: RecordedAnswer }
	| { readonly kind: "already_answered" /** What Otto recorded, once seen. */; readonly answer?: RecordedAnswer };
type Unconfirmed = {
	readonly kind: "unconfirmed";
	readonly item: OpenNeedsYou;
	readonly choice: Choice;
	readonly why: string;
};

/**
 * The answers given on this page, by their Needs you: at most one on its way for each, and none once Otto said it is
 * answered.
 */
export class Answers {
	readonly #attempts = new Map<string, Attempt>();
	/** What Otto recorded, by its Needs you, once seen in the Conversation: kept when that line is no longer shown. */
	readonly #recorded = new Map<string, RecordedAnswer>();

	/** The Conversation's lines are now `entries`: notes the answers that Otto's own replies in it say it recorded. */
	saw(entries: readonly Line[]): void {
		for (const line of entries) {
			if (line.who !== "otto" || !line.id.endsWith(COMMAND_REPLY_ID_SUFFIX)) continue;
			const read = readNeedsYouAnswered(line.text);
			if (read !== undefined) this.#recorded.set(read.id, read.answer);
		}
	}

	/**
	 * What is known of the answer to the Needs you `id`, if anything: the last one given here, unless Otto was seen to
	 * have recorded one and hasn't said what this one came to.
	 */
	of(id: string): Attempt | undefined {
		const last = this.#attempts.get(id);
		const answer = this.#recorded.get(id);
		if (answer === undefined || last?.kind === "sending" || last?.kind === "answered") return last;
		return { kind: "already_answered", answer };
	}

	/** `choice` is being sent as the answer to `item`. False, and nothing may be sent, when one is on its way or settled. */
	begin(item: OpenNeedsYou, choice: Choice): boolean {
		const last = this.of(item.id);
		if (last !== undefined && last.kind !== "unconfirmed" && last.kind !== "refused") return false;
		this.#attempts.set(item.id, {
			kind: "sending",
			item,
			choice,
			...(last?.kind === "unconfirmed" ? { unsure: last } : {}),
		});
		return true;
	}

	/** Otto said what the answer on its way to the Needs you `id` came to. */
	settled(id: string, outcome: AnswerOutcome): void {
		const last = this.#attempts.get(id);
		if (last?.kind !== "sending") return;
		switch (outcome.result) {
			case "answered":
				this.#attempts.set(id, { kind: "answered", answer: outcome });
				return;
			case "already_answered":
				this.#attempts.set(id, { kind: "already_answered" });
				return;
			case "invalid":
				this.#attempts.set(id, {
					kind: "refused",
					why: `Not answered: “${last.choice.label}” is neither one of the options nor words of your own.`,
				});
				return;
			case "not_found":
				this.#attempts.set(id, { kind: "refused", why: "Not answered: Otto doesn't know this Needs you." });
				return;
		}
	}

	/**
	 * The answer on its way to the Needs you `id` failed without Otto's word. One that never left the phone says nothing
	 * about an earlier one Otto may have: that one stays unconfirmed.
	 */
	failed(id: string, outcome: "not_sent" | "unconfirmed", why: string): void {
		const last = this.#attempts.get(id);
		if (last?.kind !== "sending") return;
		const { item, choice, unsure } = last;
		if (outcome === "unconfirmed") this.#attempts.set(id, { kind: "unconfirmed", item, choice, why });
		else this.#attempts.set(id, unsure ?? { kind: "refused", why: `Not sent: ${why}.` });
	}
}

/**
 * What a Needs you's controls show, `status` being the words for it ("" when there is nothing to say):
 * - `pending`: open, and no answer is on its way;
 * - `sending`: one is, and another can't be sent;
 * - `unconfirmed`: the link dropped before Otto said whether it recorded `retry`: not known, so not shown as answered,
 *   even when it is no longer listed as open;
 * - `answered`: Otto recorded the answer given here;
 * - `already_answered`: it isn't open, by an answer from elsewhere or from before this page was loaded.
 */
export type Controls = { readonly id: string; readonly status: string } & (
	| { readonly state: "pending" | "sending"; readonly item: OpenNeedsYou }
	| { readonly state: "unconfirmed"; readonly item: OpenNeedsYou; readonly retry: Choice }
	| { readonly state: "answered" | "already_answered" }
);

type Known = {
	/** The open Needs you items; undefined until Otto said them. */
	readonly open?: readonly OpenNeedsYou[];
};

/** The controls of the Needs you `id`; undefined until Otto said which are open. */
export function controlsOf(id: string, { open }: Known, attempt: Attempt | undefined): Controls | undefined {
	if (attempt?.kind === "answered") return { id, state: "answered", status: `Answered: “${attempt.answer.text}”.` };
	if (attempt?.kind === "sending") {
		return { id, state: "sending", status: `Sending “${attempt.choice.label}”…`, item: attempt.item };
	}
	// No longer listed as open doesn't settle it: the list may have changed just before the link dropped, with nothing
	// said of this answer. Otto's reply in the Conversation does, or its word on trying again.
	if (attempt?.kind === "unconfirmed") {
		const { item, choice, why } = attempt;
		return {
			id,
			state: "unconfirmed",
			status: `Not confirmed: ${why}. Otto may or may not have “${choice.label}”. Trying again can't answer twice.`,
			item,
			retry: choice,
		};
	}
	if (open === undefined) return undefined;
	const item = open.find((each) => each.id === id);
	if (item === undefined || attempt?.kind === "already_answered") {
		const recorded = attempt?.kind === "already_answered" ? attempt.answer : undefined;
		return {
			id,
			state: "already_answered",
			status: recorded === undefined ? "Already answered." : `Already answered: “${recorded.text}”.`,
		};
	}
	return { id, state: "pending", status: attempt?.kind === "refused" ? attempt.why : "", item };
}

/**
 * The controls `line` shows: those of the Needs you Otto wrote it for. None on any other line, nor on one that is only
 * headed like an open Needs you (the model's words, say): the controls would answer something the line doesn't say.
 */
export function lineControls(line: Line, known: Known, answers: Answers): Controls | undefined {
	const id = needsYouLineId(line);
	if (id === undefined) return undefined;
	const controls = controlsOf(id, known, answers.of(id));
	if (controls !== undefined && "item" in controls && !isLineOf(line, controls.item)) return undefined;
	return controls;
}

/** The buttons of `item`: one per option, by its number. A gated call's are the gate's own two options. */
export const choicesOf = (item: OpenNeedsYou): Choice[] =>
	item.options.map((option, i) => ({
		answer: String(i + 1),
		label: item.call === undefined ? option : option.charAt(0).toUpperCase() + option.slice(1),
	}));

/**
 * A gated call's arguments (JSON) with every character that can't be seen, or that reorders the text around it (bidi
 * controls), as its JSON escape: still the same JSON, and what is read is what runs.
 */
export const visibleArgs = (args: string): string =>
	args.replace(/[\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, escaped);
