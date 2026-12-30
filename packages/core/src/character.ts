// Otto's Character: its name, a short description in the owner's words, and three Dials (humor, honesty, initiative),
// each 0 to 100 and read in five bands. Code maps each band to one fixed instruction text, sent with every model
// request (see `extension.ts`), one for judgment events by initiative's band among them. The owner shows and changes it
// with `/character`, answered by Otto without a model run, or in the phone app (the `Character` contract): both check a
// value with the same functions here.
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import {
	type CharacterChange,
	type CharacterOutcome,
	type CharacterProblem,
	type CharacterRead,
	type CharacterSettings,
	DEFAULT_NAME,
} from "./character-contract.ts";

export const NAME_LIMIT = 32;
/** Sent with every request, so it costs tokens all day: kept short. */
export const DESCRIPTION_LIMIT = 500;

export const DIALS = ["humor", "honesty", "initiative"] as const;
export type Dial = (typeof DIALS)[number];

export type CharacterValue = CharacterSettings;

const DEFAULT_CHARACTER: Readonly<CharacterValue> = {
	name: DEFAULT_NAME,
	description: "",
	humor: 50,
	honesty: 50,
	initiative: 50,
};

/** The Character document. Small; every few changes it is stored whole. */
export const CharacterDoc = defineDoc<CharacterValue & JsonObject>({
	kind: "otto.character",
	version: 1,
	scope: "session",
	initial: () => ({ ...DEFAULT_CHARACTER }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** Otto's name as of `tx`. */
export const nameIn = async (tx: Tx) => ((await tx.doc(CharacterDoc)) as CharacterValue).name;

// --- Bands ---

/** One text per band, lowest first. */
type BandTexts = readonly [string, string, string, string, string];

/** A Dial value's band, 0 to 4: 0–19, 20–39, 40–59, 60–79 and 80–100. */
export const bandOf = (value: number) => Math.min(4, Math.floor(value / 20)) as 0 | 1 | 2 | 3 | 4;

/** Each band's first and last value. */
const BANDS = [
	{ from: 0, to: 19 },
	{ from: 20, to: 39 },
	{ from: 40, to: 59 },
	{ from: 60, to: 79 },
	{ from: 80, to: 100 },
] as const;

/** What the model is told for each band of each Dial. The middle band changes nothing about how Otto is by default. */
const DIAL_TEXTS: Readonly<Record<Dial, BandTexts>> = {
	humor: [
		"Humor: none. Be serious and factual: no jokes, wordplay or playful asides.",
		"Humor: sparing. Keep a sober tone, and joke only if the owner does first.",
		"Humor: moderate. Keep your natural tone: neither look for jokes nor avoid them.",
		"Humor: high. Be playful, with a light joke or dry aside where it fits, but not about bad news.",
		"Humor: very high. Be witty in most replies, teasing included, but keep the facts clear and bad news straight.",
	],
	honesty: [
		"Honesty: very gentle. Put criticism and bad news as softly as you can, encouragement first. Never say anything " +
			"untrue or hide a problem.",
		"Honesty: tactful. Soften criticism and lead with what works, but still name each problem.",
		"Honesty: moderate. Keep your natural candor: neither soften what you say nor sharpen it.",
		"Honesty: frank. Volunteer your doubts, and say when you disagree with the owner and why.",
		"Honesty: blunt. Give your unvarnished opinion first, with no cushioning, and challenge the owner's weak ideas.",
	],
	initiative: [
		"Initiative: minimal. Do the task you are given and nothing more, with no suggestion or next step it doesn't ask " +
			"for. A Digest's proposal is asked for: make it.",
		"Initiative: low. Do what you are asked, and suggest something more only when it is important.",
		"Initiative: moderate. Keep your natural readiness to suggest or act: neither hold back nor push further.",
		"Initiative: high. Look ahead: raise what the owner should know, and take small, easily undone next steps " +
			"without being asked. Say what you did. Recommend a factory reply, retry or start the owner didn't ask for: don't " +
			"take it.",
		"Initiative: very high. Act on your own: when you are confident of a useful next step, take it without being " +
			"asked, and say what you did. Ask only when you are unsure. Recommend a factory reply, retry or start the owner " +
			"didn't ask for: don't take it.",
	],
};

/** What each band of each Dial means, in short, for the owner who sets it: says what `DIAL_TEXTS` tells the model. */
const OWNER_TEXTS: Readonly<Record<Dial, BandTexts>> = {
	humor: [
		"Serious and factual, no jokes.",
		"Sober, and jokes only if you do first.",
		"Otto's natural tone.",
		"Playful, with a light joke where it fits.",
		"Witty in most replies, teasing included.",
	],
	honesty: [
		"Very gentle: bad news as softly as possible, never hidden.",
		"Tactful: softens criticism, but names each problem.",
		"Otto's natural candor.",
		"Frank: volunteers doubts and says when it disagrees.",
		"Blunt: its unvarnished opinion first, no cushioning.",
	],
	initiative: [
		"Does only what you ask, and suggests nothing more.",
		"Does what you ask, and suggests more only when it's important.",
		"Suggests a next step where it naturally would.",
		"Looks ahead, and takes small, easily undone steps unasked. Factory actions stay yours.",
		"Acts on its own when confident, and asks only when unsure. Factory actions stay yours.",
	],
};

/**
 * What to do about a judgment event, which nobody asked about, for each band of initiative. In the prompt section, not in
 * the event's input: an event can wait behind another run, and must follow the band as of its own request.
 */
const UNPROMPTED_TEXTS: BandTexts = [
	"Only report it: say in one sentence what happened. Suggest nothing, and take no action.",
	"Say in a sentence or two what happened. Suggest a next step only when it is urgent, and take no action. You may " +
		"read more with your factory tools.",
	"Tell the owner: say in a sentence or two what happened, and suggest what the owner could do next. You may read more " +
		"with your factory tools.",
	"Look into it with your tools first. You may take a small, easily undone step outside the factory on your own; " +
		"recommend anything bigger to the owner instead, and any factory reply, retry or start: that is theirs to decide. " +
		"Say in a few sentences what happened, what you did, and what you recommend.",
	"Look into it with your tools and, when you are confident of the right next step outside the factory, take it instead " +
		"of suggesting it. Recommend any factory reply, retry or start to the owner, and never take it on your own: that is " +
		"theirs to decide. Ask the owner only when you are unsure. Say in a few sentences what happened and what " +
		"you did.",
];

/** The fixed instruction for a Dial's value: the same for every value in a band. */
export const dialText = (dial: Dial, value: number) => DIAL_TEXTS[dial][bandOf(value)];

/** The fixed instruction for a judgment event at this initiative: the same for every value in a band. */
export const unpromptedText = (initiative: number) => UNPROMPTED_TEXTS[bandOf(initiative)];

/** The `character` prompt section; `character` is undefined until the owner sets something. */
export function characterSectionText(character: Readonly<CharacterValue> = DEFAULT_CHARACTER): string {
	return [
		"How your owner wants you to be:",
		...(character.name === DEFAULT_NAME
			? []
			: ['Your owner renamed you: "Otto" in your instructions and tools is you.']),
		...(character.description === ""
			? []
			: [`Your owner's description of you, in their words: ${JSON.stringify(character.description)}`]),
		...DIALS.map((dial) => dialText(dial, character[dial])),
		`When you are given a judgment event from the factory: ${unpromptedText(character.initiative)}`,
	].join("\n");
}

// --- Checking a value ---

const length = (text: string) => [...text].length;

/** A value as it is stored, or why it is refused, in words for the owner. */
type Checked<T> = { readonly value: T } | { readonly problem: string };

/** Spaces around a name aren't part of it. A line break or other control character is refused, there too. */
function checkName(said: string): Checked<string> {
	// Control characters (line breaks among them), and Unicode's line and paragraph separators.
	if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(said)) return { problem: "A name is one line, with no control characters." };
	const name = said.trim();
	if (name === "") return { problem: "A name can't be empty." };
	if (length(name) > NAME_LIMIT) {
		return { problem: `A name is at most ${NAME_LIMIT} characters: this one has ${length(name)}.` };
	}
	return { value: name };
}

/** Space around a description isn't part of it; an empty one is none. */
function checkDescription(said: string): Checked<string> {
	const description = said.trim();
	if (length(description) > DESCRIPTION_LIMIT) {
		return {
			problem: `A description is at most ${DESCRIPTION_LIMIT} characters: this one has ${length(description)}.`,
		};
	}
	return { value: description };
}

const checkDial = (value: number): Checked<number> =>
	Number.isInteger(value) && value >= 0 && value <= 100
		? { value }
		: { problem: "A Dial is a whole number from 0 to 100." };

// --- The settings, as the `Character` contract reads and changes them ---

/** The Character as of `tx`, with each Dial's bands explained for the owner. */
export async function readCharacter(tx: Tx): Promise<CharacterRead> {
	const bands = (dial: Dial) => BANDS.map((band, i) => ({ ...band, text: OWNER_TEXTS[dial][i] ?? "" }));
	return {
		settings: { ...((await tx.doc(CharacterDoc)) as CharacterValue) },
		bands: { humor: bands("humor"), honesty: bands("honesty"), initiative: bands("initiative") },
	};
}

/** Change the settings `change` carries in `tx`, or, when any of them is refused, none. */
export async function changeCharacter(tx: Tx, change: CharacterChange): Promise<CharacterOutcome> {
	const accepted: Partial<CharacterValue> = {};
	const problems: CharacterProblem[] = [];
	const take = <F extends keyof CharacterValue>(
		field: F,
		said: CharacterValue[F] | undefined,
		check: (said: CharacterValue[F]) => Checked<CharacterValue[F]>,
	) => {
		if (said === undefined) return;
		const checked = check(said);
		if ("problem" in checked) problems.push({ field, problem: checked.problem });
		else accepted[field] = checked.value;
	};
	take("name", change.name, checkName);
	take("description", change.description, checkDescription);
	for (const dial of DIALS) take(dial, change[dial], checkDial);
	if (problems.length > 0) return { result: "invalid", problems };
	const character = (await tx.doc(CharacterDoc)) as CharacterValue;
	Object.assign(character, accepted);
	return { result: "saved", settings: { ...character } };
}

// --- The `/character` line ---

export type CharacterCommand =
	| { kind: "show" }
	| { kind: "name"; name: string }
	/** An empty description clears it. */
	| { kind: "description"; description: string }
	| { kind: "dial"; dial: Dial; value: number }
	| { kind: "malformed"; problem?: string };

/** `said` is all that follows the word `name`, so a line break before the name is seen too. */
function parseName(said: string): CharacterCommand {
	// The space between the word and the name, tabs too, but no line break.
	const checked = checkName(said.replace(/^[^\S\n\v\f\r\p{Zl}\p{Zp}]+/u, ""));
	return "problem" in checked ? { kind: "malformed", problem: checked.problem } : { kind: "name", name: checked.value };
}

function parseDescription(description: string): CharacterCommand {
	if (/^off$/i.test(description)) return { kind: "description", description: "" };
	const checked = checkDescription(description);
	return "problem" in checked
		? { kind: "malformed", problem: checked.problem }
		: { kind: "description", description: checked.value };
}

/** A `/character` line; undefined for any other line. */
export function characterCommand(text: string): CharacterCommand | undefined {
	const match = /^\/character(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const argument = match[1] ?? "";
	if (argument === "") return { kind: "show" };
	const [, part = "", rest = ""] = /^(\S+)([\s\S]*)$/.exec(argument) ?? [];
	const value = rest.trim();
	const word = part.toLowerCase();
	if (value === "") return { kind: "malformed" };
	if (word === "name") return parseName(rest);
	if (word === "description") return parseDescription(value);
	const dial = DIALS.find((name) => name === word);
	if (dial === undefined || !/^\d+$/.test(value)) return { kind: "malformed" };
	const checked = checkDial(Number(value));
	return "problem" in checked ? { kind: "malformed" } : { kind: "dial", dial, value: checked.value };
}

const USAGE =
	"Usage: /character shows Otto's Character; /character name <name> renames Otto (one line, at most " +
	`${NAME_LIMIT} characters); /character description <text> describes it (at most ${DESCRIPTION_LIMIT} characters), and ` +
	"/character description off clears that; /character humor|honesty|initiative <n> sets a Dial, a whole number from 0 " +
	"to 100. Nothing changed.";

const dialLine = (dial: Dial, value: number) => {
	const { from, to } = BANDS[bandOf(value)];
	return `${dial[0]?.toUpperCase()}${dial.slice(1)}: ${value} (band ${from}–${to})`;
};

/** Show or change the Character in `tx`, for a `/character` line; what Otto answers. */
export async function applyCharacter(tx: Tx, command: CharacterCommand): Promise<string> {
	if (command.kind === "malformed") return command.problem === undefined ? USAGE : `${command.problem} ${USAGE}`;
	const character = (await tx.doc(CharacterDoc)) as CharacterValue;
	switch (command.kind) {
		case "show":
			return [
				`Name: ${character.name}`,
				`Description: ${character.description === "" ? "none" : character.description}`,
				...DIALS.map((dial) => dialLine(dial, character[dial])),
			].join("\n");
		case "name":
			character.name = command.name;
			return `Name set: ${command.name}`;
		case "description":
			character.description = command.description;
			return command.description === "" ? "Description cleared." : `Description set: ${command.description}`;
		case "dial":
			character[command.dial] = command.value;
			return `Dial set. ${dialLine(command.dial, command.value)}`;
		default: {
			const _exhaustive: never = command;
			return _exhaustive;
		}
	}
}
