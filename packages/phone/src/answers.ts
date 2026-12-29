// The controls on a Needs you's line, decided without a page: what each shows (open, an answer or a dismissal on its
// way, answered, answered elsewhere, dismissed, or not confirmed), from Otto's open items, lines and word on the closed
// ones, and what was done on this page. Pure, so Node's unit tests run it; `controls.ts` draws it.
import {
	type AnswerOutcome,
	COMMAND_REPLY_ID_SUFFIX,
	type Dismissal,
	type NeedsYouStatus,
	type RecordedAnswer,
	readNeedsYouAnswered,
} from "@otto/core/conversation";
import type { OpenNeedsYou } from "./client.ts";
import { type ClosedAs, isLineOf, needsYouLineId } from "./deeplink.ts";
import { escaped, type Line } from "./view.ts";

/** One answer the owner picks: what goes to Otto (an option's number or their own words), and how the page names it. */
export type Choice = { readonly answer: string; readonly label: string };

/** What the owner does about a Needs you: an answer, or closing it without one, under the request ID it is sent with. */
type Act = Choice | { readonly dismissal: string };

/** What became of the last thing done on this page about one Needs you. `item` is the Needs you as it was then. */
type Attempt =
	| {
			readonly kind: "sending";
			readonly item: OpenNeedsYou;
			readonly act: Act;
			/** The one before this, when Otto never confirmed it. */
			readonly unsure?: Unconfirmed;
	  }
	| Unconfirmed
	/** It changed nothing: it never left the phone, or Otto refused it. */
	| { readonly kind: "refused"; readonly why: string }
	| { readonly kind: "answered"; readonly answer: RecordedAnswer };
type Unconfirmed = {
	readonly kind: "unconfirmed";
	readonly item: OpenNeedsYou;
	readonly act: Act;
	readonly why: string;
};

/** What Otto said of a Needs you that isn't open, whoever closed it: for good. */
type Closed =
	| { readonly kind: "already_answered" /** What Otto recorded, once seen. */; readonly answer?: RecordedAnswer }
	| { readonly kind: "dismissed" }
	/** Otto has no such Needs you. */
	| { readonly kind: "not_found" };

/**
 * The answers and dismissals given on this page, by their Needs you: at most one on its way for each, and none once Otto
 * said it is answered or dismissed.
 */
export class Answers {
	readonly #attempts = new Map<string, Attempt>();
	/** What Otto said of those that aren't open: kept when the lines that say so are no longer shown. */
	readonly #closed = new Map<string, Closed>();

	/** The Conversation's lines are now `entries`: notes the answers that Otto's own replies in it say it recorded. */
	saw(entries: readonly Line[]): void {
		for (const line of entries) {
			if (line.who !== "otto" || !line.id.endsWith(COMMAND_REPLY_ID_SUFFIX)) continue;
			const read = readNeedsYouAnswered(line.text);
			if (read !== undefined) this.#closed.set(read.id, { kind: "already_answered", answer: read.answer });
		}
	}

	/** Otto said where these Needs you items stand. */
	told(statuses: readonly NeedsYouStatus[]): void {
		for (const { needsYou, status, answer } of statuses) {
			if (status === "answered") this.#alreadyAnswered(needsYou, answer);
			else if (status !== "open") this.#closed.set(needsYou, { kind: status });
		}
	}

	/** The answer seen before stands when Otto now gives none. */
	#alreadyAnswered(id: string, answer?: RecordedAnswer): void {
		if (answer !== undefined) this.#closed.set(id, { kind: "already_answered", answer });
		else if (this.#closed.get(id)?.kind !== "already_answered") this.#closed.set(id, { kind: "already_answered" });
	}

	/**
	 * What is known of the Needs you `id`, if anything: what Otto said closed it, or the last thing done here, which comes
	 * first while it is on its way and once Otto recorded it as the answer.
	 */
	of(id: string): Attempt | Closed | undefined {
		const last = this.#attempts.get(id);
		return last?.kind === "sending" || last?.kind === "answered" ? last : (this.#closed.get(id) ?? last);
	}

	/** How the Needs you `id` was closed, as far as Otto said. */
	closed(id: string): ClosedAs | undefined {
		const known = this.of(id);
		switch (known?.kind) {
			case "answered":
			case "already_answered":
				return "answered";
			case "dismissed":
			case "not_found":
				return known.kind;
			default:
				return undefined;
		}
	}

	/** `choice` is being sent as the answer to `item`. False, and nothing may be sent, when one is on its way or settled. */
	begin(item: OpenNeedsYou, choice: Choice): boolean {
		return this.#begin(item, () => choice) !== undefined;
	}

	/**
	 * `item` is being dismissed: the request ID to send that under, the same again after one Otto never confirmed.
	 * Undefined, and nothing may be sent, when an answer or a dismissal is on its way or settled.
	 */
	beginDismissal(item: OpenNeedsYou): string | undefined {
		return this.#begin(item, (unsure) =>
			unsure !== undefined && "dismissal" in unsure.act ? unsure.act : { dismissal: crypto.randomUUID() },
		)?.dismissal;
	}

	#begin<T extends Act>(item: OpenNeedsYou, actAfter: (unsure: Unconfirmed | undefined) => T): T | undefined {
		const last = this.of(item.id);
		if (last !== undefined && last.kind !== "unconfirmed" && last.kind !== "refused") return undefined;
		const unsure = last?.kind === "unconfirmed" ? last : undefined;
		const act = actAfter(unsure);
		this.#attempts.set(item.id, { kind: "sending", item, act, ...(unsure === undefined ? {} : { unsure }) });
		return act;
	}

	/** Otto said what the answer on its way to the Needs you `id` came to. */
	settled(id: string, outcome: AnswerOutcome): void {
		const last = this.#attempts.get(id);
		if (last?.kind !== "sending" || "dismissal" in last.act) return;
		this.#attempts.delete(id);
		switch (outcome.result) {
			case "answered":
				this.#attempts.set(id, { kind: "answered", answer: outcome });
				return;
			case "already_answered":
				this.#alreadyAnswered(id);
				return;
			case "invalid":
				this.#attempts.set(id, {
					kind: "refused",
					why: `Not answered: “${last.act.label}” is neither one of the options nor words of your own.`,
				});
				return;
			case "not_found":
				this.#attempts.set(id, { kind: "refused", why: "Not answered: Otto doesn't know this Needs you." });
				return;
			case "dismissed":
				this.#closed.set(id, { kind: "dismissed" });
				return;
		}
	}

	/** Otto said what the dismissal on its way of the Needs you `id` came to. */
	dismissed(id: string, { result, answer }: Dismissal): void {
		const last = this.#attempts.get(id);
		if (last?.kind !== "sending" || !("dismissal" in last.act)) return;
		this.#attempts.delete(id);
		switch (result) {
			case "dismissed":
			case "already_dismissed":
				this.#closed.set(id, { kind: "dismissed" });
				return;
			case "already_answered":
				this.#alreadyAnswered(id, answer);
				return;
			case "not_found":
				this.#attempts.set(id, { kind: "refused", why: "Not dismissed: Otto doesn't know this Needs you." });
				return;
		}
	}

	/**
	 * `items` are being dismissed together, under `requestId`. Gives the IDs of those now shown as being dismissed: not one
	 * already closed, or with something else on its way, which Otto's word on the whole still settles.
	 */
	beginDismissals(items: readonly OpenNeedsYou[], requestId: string): string[] {
		const begun = items.filter((item) => this.#begin(item, () => ({ dismissal: requestId })) !== undefined);
		return begun.map(({ id }) => id);
	}

	/** Otto said what each of the Needs you items dismissed together came to. */
	dismissedTogether(dismissals: readonly Dismissal[]): void {
		for (const dismissal of dismissals) {
			const { needsYou, result, answer } = dismissal;
			this.dismissed(needsYou, dismissal);
			// An answer to it may be on its way still: this is known of it whatever that comes to.
			if (result === "already_answered") this.#alreadyAnswered(needsYou, answer);
			else if (result !== "not_found") this.#closed.set(needsYou, { kind: "dismissed" });
		}
	}

	/**
	 * What is on its way to the Needs you `id` failed without Otto's word. One that never left the phone says nothing
	 * about an earlier one Otto may have: that one stays unconfirmed.
	 */
	failed(id: string, outcome: "not_sent" | "unconfirmed", why: string): void {
		const last = this.#attempts.get(id);
		if (last?.kind !== "sending") return;
		const { item, act, unsure } = last;
		if (outcome === "unconfirmed") this.#attempts.set(id, { kind: "unconfirmed", item, act, why });
		else this.#attempts.set(id, unsure ?? { kind: "refused", why: `Not sent: ${why}.` });
	}
}

/**
 * What a Needs you's controls show, `status` being the words for it ("" when there is nothing to say):
 * - `pending`: open, and nothing is on its way;
 * - `sending`, `dismissing`: an answer, or a dismissal, is, and nothing else can be sent;
 * - `unconfirmed`: the link dropped before Otto said whether it recorded `retry`: not known, so not shown as answered or
 *   dismissed, even when it is no longer listed as open;
 * - `answered`: Otto recorded the answer given here;
 * - `already_answered`: answered from elsewhere or before this page was loaded;
 * - `dismissed`: closed without an answer, from here or elsewhere;
 * - `closed`: it isn't open, and Otto hasn't said yet which of those it is.
 */
export type Controls = { readonly id: string; readonly status: string } & (
	| { readonly state: "pending" | "sending" | "dismissing"; readonly item: OpenNeedsYou }
	| { readonly state: "unconfirmed"; readonly item: OpenNeedsYou; readonly retry: Choice | "dismiss" }
	| { readonly state: "answered" | "already_answered" | "dismissed" | "closed" }
);

type Known = {
	/** The open Needs you items; undefined until Otto said them. */
	readonly open?: readonly OpenNeedsYou[];
};

/** The controls of the Needs you `id`; undefined until Otto said which are open, and for one Otto doesn't know. */
export function controlsOf(id: string, { open }: Known, known: ReturnType<Answers["of"]>): Controls | undefined {
	switch (known?.kind) {
		case "answered":
			return { id, state: "answered", status: `Answered: “${known.answer.text}”.` };
		case "already_answered": {
			const status = known.answer === undefined ? "Already answered." : `Already answered: “${known.answer.text}”.`;
			return { id, state: "already_answered", status };
		}
		case "dismissed":
			return { id, state: "dismissed", status: "Dismissed. Nothing was answered or run." };
		case "not_found":
			return undefined;
		case "sending": {
			const { act, item } = known;
			if ("dismissal" in act) return { id, state: "dismissing", status: "Dismissing…", item };
			return { id, state: "sending", status: `Sending “${act.label}”…`, item };
		}
		// No longer listed as open doesn't settle it: the list may have changed just before the link dropped, with nothing
		// said of this one. Otto's word on where it stands does, its reply in the Conversation, or its word on trying again.
		case "unconfirmed": {
			const { item, act, why } = known;
			const [may, retry] =
				"dismissal" in act
					? (["have dismissed it. Trying again can't dismiss twice.", "dismiss"] as const)
					: ([`have “${act.label}”. Trying again can't answer twice.`, act] as const);
			return { id, state: "unconfirmed", status: `Not confirmed: ${why}. Otto may or may not ${may}`, item, retry };
		}
	}
	if (open === undefined) return undefined;
	const item = open.find((each) => each.id === id);
	if (item === undefined) return { id, state: "closed", status: "No longer open." };
	return { id, state: "pending", status: known?.kind === "refused" ? known.why : "", item };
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
