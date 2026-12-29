// The composer's command suggestions, the picker of the open Needs you items that `/answer` opens, and its "Dismiss all",
// decided without a page. Pure, so Node's unit tests run it; `main.ts` draws them.
import { ageText } from "@otto/core/age";
import type { Dismissal } from "@otto/core/conversation";
import { type Answers, controlsOf } from "./answers.ts";
import type { OpenNeedsYou } from "./client.ts";
import { visible } from "./view.ts";

/** A command the composer suggests. */
export type Suggestion = { readonly command: "/answer" | "/needs"; readonly description: string };

const COMMANDS: readonly Suggestion[] = [
	{ command: "/answer", description: "Pick an open Needs you and answer it" },
	{ command: "/needs", description: "List the open Needs you items" },
];

/** The commands that start with the composer's `text`: none unless it is a slash and nothing but a command's start. */
export const suggestionsFor = (text: string): readonly Suggestion[] =>
	text.startsWith("/") ? COMMANDS.filter(({ command }) => command.startsWith(text)) : [];

/** The suggestion chosen after an arrow key, from `at` of `count`: past an end, the other one. */
export const step = (at: number, by: 1 | -1, count: number): number => (at + by + count) % count;

/** One open Needs you in the picker, as text to show. */
export type PickerEntry = {
	readonly id: string;
	readonly decision: string;
	/** A gated call's tool, or that it is a question; when it was asked; its ID; and what is on its way or not confirmed. */
	readonly about: string;
};

/**
 * The picker's entries, oldest first: every open Needs you but those answered or dismissed, which the list of open ones
 * may still hold for a moment.
 */
export function pickerEntries(open: readonly OpenNeedsYou[], answers: Answers, now: number): PickerEntry[] {
	return [...open]
		.sort((a, b) => a.askedAt - b.askedAt)
		.flatMap((item) => {
			const controls = controlsOf(item.id, { open }, answers.of(item.id));
			if (controls === undefined || !("item" in controls)) return [];
			const about = [
				item.call === undefined ? "Question" : `Gated call: ${visible(item.call.tool)}`,
				`asked ${ageText(item.askedAt, now)}`,
				item.id,
				...(controls.state === "sending" ? ["sending your answer"] : []),
				...(controls.state === "dismissing" ? ["dismissing it"] : []),
				...(controls.state === "unconfirmed"
					? [`your ${controls.retry === "dismiss" ? "dismissal" : "answer"} isn't confirmed`]
					: []),
			];
			return [{ id: item.id, decision: visible(item.decision), about: about.join(" · ") }];
		});
}

/** What the picker says above its `entries` (undefined until Otto said which are open); `up`: Otto can be reached. */
export function pickerText(entries: readonly PickerEntry[] | undefined, up: boolean): string {
	if (entries === undefined) return "Otto hasn't said yet which Needs you items are open.";
	const unreachable = up ? "" : " Otto can't be reached now: this is what was open last.";
	if (entries.length === 0) return `There is nothing to answer: no Needs you is open.${unreachable}`;
	const count = entries.length === 1 ? "1 Needs you is open." : `${entries.length} Needs you items are open.`;
	return `${count} Choose one to answer.${unreachable}`;
}

/** What the confirmation of "Dismiss all" shows. */
export type DismissAllView = {
	/** What will happen, is happening, or came of it. */
	readonly text: string;
	/** The button that sends it; undefined once Otto said what came of it. */
	readonly send?: string;
	/** Whether that button does nothing now: it is on its way, or Otto can't be reached. */
	readonly off: boolean;
	/** The button that closes the confirmation. */
	readonly leave: "Cancel" | "Close";
};

/**
 * One "Dismiss all", from its confirmation to what Otto says came of it. It is for `items`, those listed when the
 * confirmation opened, and no other, however the list changes. Every try is sent under the same request ID, so Otto
 * dismisses nothing twice.
 */
export class DismissAll {
	readonly items: readonly OpenNeedsYou[];
	readonly requestId = crypto.randomUUID();
	#sending = false;
	/** Why the last try has no result; `unconfirmed` also while an earlier one may have reached Otto. */
	#failure: { readonly outcome: "not_sent" | "unconfirmed"; readonly why: string } | undefined;
	#results: readonly Dismissal[] | undefined;

	constructor(items: readonly OpenNeedsYou[]) {
		this.items = [...items];
	}

	get ids(): string[] {
		return this.items.map(({ id }) => id);
	}

	get sending(): boolean {
		return this.#sending;
	}

	/** Whether Otto may have it without having said what came of it: kept, to be tried again as it is. */
	get unconfirmed(): boolean {
		return this.#results === undefined && !this.#sending && this.#failure?.outcome === "unconfirmed";
	}

	/** What the picker calls it once its dialog was left while on its way or not confirmed. */
	get keptText(): string {
		const { length } = this.items;
		const items = `${length} ${length === 1 ? "item" : "items"}`;
		return this.#sending ? `Dismissing ${items}…` : `Not confirmed: dismissing ${items}`;
	}

	/** It is being sent. False, and nothing may be sent, while it is on its way or once Otto said what came of it. */
	begin(): boolean {
		if (this.#sending || this.#results !== undefined) return false;
		this.#sending = true;
		return true;
	}

	/** Otto said what each item came to. */
	settled(results: readonly Dismissal[]): void {
		this.#sending = false;
		this.#results = results;
	}

	/** It failed without Otto's word. One that never left the phone says nothing about an earlier one Otto may have. */
	failed(outcome: "not_sent" | "unconfirmed", why: string): void {
		this.#sending = false;
		if (outcome === "unconfirmed" || this.#failure?.outcome !== "unconfirmed") this.#failure = { outcome, why };
	}

	/** `up`: Otto can be reached. */
	view(up: boolean): DismissAllView {
		if (this.#results !== undefined) return { text: dismissedText(this.#results), off: true, leave: "Close" };
		const { length } = this.items;
		const these = length === 1 ? "this Needs you" : `these ${length} Needs you items`;
		if (this.#sending) {
			return { text: `Dismissing ${these}…`, send: "Dismissing…", off: true, leave: "Close" };
		}
		const unreachable = up ? "" : " Otto can't be reached now.";
		if (this.#failure !== undefined) {
			const { outcome, why } = this.#failure;
			const text =
				outcome === "unconfirmed"
					? `Not confirmed: ${why}. Otto may or may not have dismissed ${these}. Trying again can't dismiss twice.`
					: `Not sent: ${why}. Nothing was dismissed.`;
			return { text: `${text}${unreachable}`, send: "Try again", off: !up, leave: "Close" };
		}
		const effect =
			length === 1
				? "1 Needs you will close. It won't be answered or run"
				: `${length} Needs you items will close. They won't be answered or run`;
		return {
			text: `${effect}, and nothing changes in Factory.${unreachable}`,
			send: length === 1 ? "Dismiss 1 item" : `Dismiss ${length} items`,
			off: !up,
			leave: "Cancel",
		};
	}
}

/** What came of dismissing several at once: how many were dismissed, and how many were closed before, and how. */
export function dismissedText(results: readonly Dismissal[]): string {
	const count = (result: Dismissal["result"]) => results.filter((each) => each.result === result).length;
	const [dismissed, answered, before, unknown] = [
		count("dismissed"),
		count("already_answered"),
		count("already_dismissed"),
		count("not_found"),
	];
	const were = (n: number) => `${n} ${n === 1 ? "was" : "were"}`;
	return [
		dismissed === 0
			? "Nothing was dismissed now."
			: `Dismissed ${dismissed} Needs you${dismissed === 1 ? "" : " items"}. Nothing was answered or run.`,
		...(answered === 0 ? [] : [`${were(answered)} already answered, and left as answered.`]),
		...(before === 0 ? [] : [`${were(before)} already dismissed.`]),
		...(unknown === 0 ? [] : [`Otto doesn't know ${unknown} of them.`]),
	].join(" ");
}
