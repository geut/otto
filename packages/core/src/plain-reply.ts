// Whether a line of the owner's plainly answers an open Needs you, decided by fixed rules before any model sees the line
// (see the ticket's adr.md, #56). What it takes as an answer can let a gated call through, so it takes a line only as a
// whole, and only when both the Needs you and the choice are plain. To widen the phrases, keep that: no plain target, no
// answer.
import type { NeedsYouItem } from "./needs-you.ts";

/**
 * What a plain reply comes to: the answer to one Needs you, by its option's number (1-based), or a plain choice that
 * could be meant for more than one Needs you or option (`which`), which answers nothing.
 */
export type PlainReply = { kind: "answer"; id: string; option: number } | { kind: "which" };

/** Phrases that say yes, and those that say no, as `phraseOf` writes them. */
const YES = ["yes", "yep", "yeah", "yup", "go ahead", "go for it", "do it", "proceed", "approve", "approved"];
const NO = ["no", "nope", "nah", "dont", "do not", "dont go ahead", "do not go ahead", "dont do it", "do not do it"];
/** Words that say nothing by themselves: "ok" alone is as often an acknowledgment as a yes. */
const FILLER = /(?<![\w'-])(?:ok|okay|please|sure|thanks|thank you|otto)(?![\w'-])/g;
/** Words that lead to a Needs you's ID, as in "go ahead with Needs you 1a2b3c4d". */
const LEADS = new Set(["needs", "you", "with", "on", "for", "to", "and"]);

const madeOf = (phrases: readonly string[]) => new RegExp(`^(?:${phrases.join("|")})(?: (?:${phrases.join("|")}))*$`);
const ALL_YES = madeOf(YES);
const ALL_NO = madeOf(NO);

/**
 * `text` in lower case, on one line, without the punctuation around it. A question mark stays (a question chooses
 * nothing), and so does what makes another number of the digits after it: the point of ".5", the dash of "–1".
 */
const fold = (text: string) =>
	text
		.toLowerCase()
		.replace(/[‘’]/g, "'")
		.replace(/\s+/g, " ")
		.replace(/^(?:[\s;:!"“”'`()[\]_*]|[.,…–—](?![.,…–—]*\d))+|[\s.,;:!…"“”'`()[\]_*–—]+$/g, "");

/** `folded` without its filler. */
const bare = (folded: string) => fold(folded.replace(FILLER, " "));

/** `folded` as `YES` and `NO` are written: words alone, without filler. */
const phraseOf = (folded: string) =>
	bare(folded)
		.replaceAll("'", "")
		.replace(/[\s.,;:!…"“”`()[\]_*–—-]+/g, " ")
		.trim();

/** The options (1-based) `said`, a folded line, plainly chooses: by text, by number, or by a yes or no when one option is each. */
function chosen(said: string, options: readonly string[]): number[] {
	const folded = options.map(fold);
	const numbersOf = (test: (option: string) => boolean) => folded.flatMap((option, i) => (test(option) ? [i + 1] : []));
	const words = bare(said);
	const found = new Set(numbersOf((option) => said !== "" && option === said));
	if (found.size === 0 && words !== "")
		for (const option of numbersOf((other) => bare(other) === words)) found.add(option);
	const number = Number(/^(?:option )?(\d+)$/.exec(words)?.[1]);
	if (number >= 1 && number <= options.length) found.add(number);
	if (found.size > 0) return [...found];
	const yes = numbersOf((option) => ALL_YES.test(phraseOf(option)));
	const no = numbersOf((option) => ALL_NO.test(phraseOf(option)));
	if (yes.length !== 1 || no.length !== 1) return [];
	const phrase = phraseOf(said);
	return ALL_YES.test(phrase) ? yes : ALL_NO.test(phrase) ? no : [];
}

/** Take the IDs of `open` items out of `folded`, with the words that lead to them. */
function named(folded: string, open: readonly NeedsYouItem[]): { ids: Set<string>; rest: string } {
	const ids = new Set<string>();
	const rest: string[] = [];
	for (const word of folded.split(" ")) {
		const id = open.find((item) => item.id.toLowerCase() === fold(word))?.id;
		if (id === undefined) {
			rest.push(word);
			continue;
		}
		ids.add(id);
		while (LEADS.has(rest.at(-1) ?? "")) rest.pop();
	}
	return { ids, rest: fold(rest.join(" ")) };
}

/**
 * Read the owner's `line` as a reply to the `open` Needs you items; undefined when it isn't plainly one, and the model
 * gets it. It is meant for the open items whose IDs it names, or else for any open one.
 */
export function plainReply(line: string, open: readonly NeedsYouItem[]): PlainReply | undefined {
	const { ids, rest } = named(fold(line), open);
	const targets = ids.size === 0 ? open : open.filter((item) => ids.has(item.id));
	const choices = targets.map((item) => ({ id: item.id, options: chosen(rest, item.options) }));
	if (choices.every(({ options }) => options.length === 0)) return undefined;
	const [only, ...others] = choices;
	const [option, ...more] = only?.options ?? [];
	if (only === undefined || option === undefined || others.length > 0 || more.length > 0) return { kind: "which" };
	return { kind: "answer", id: only.id, option };
}
