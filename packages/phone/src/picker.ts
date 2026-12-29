// The composer's command suggestions, and the picker of the open Needs you items that `/answer` opens, decided without a
// page. Pure, so Node's unit tests run it; `main.ts` draws them.
import { ageText } from "@otto/core/age";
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
	/** A gated call's tool, or that it is a question; when it was asked; its ID; and its answer's status, if any. */
	readonly about: string;
};

/**
 * The picker's entries, oldest first: every open Needs you but those with an answer recorded, which the list of open ones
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
				...(controls.state === "unconfirmed" ? ["your answer isn't confirmed"] : []),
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
