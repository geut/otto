// What Otto puts in a Notion page's properties: one named value turned into what Notion takes for the property's type, and
// how to tell that Notion has it. Anything it can't set (a property that isn't there, another type, an option that doesn't
// exist) is refused here, before a write, with a text that names the property.
import { arr, compile, nullable, obj, opt, type Static, str, unknown } from "@earendil-works/pi-schema";
import { cut, quoted } from "./remote.ts";

/** A value as a tool call gives it. Null empties the property. */
export type NotionValue =
	| string
	| number
	| boolean
	| null
	| readonly string[]
	| { readonly start: string; readonly end?: string | null | undefined };

/** A property as a data source's schema, or a page, describes it: its type, and its settings or value under that name. */
export type NotionProperty = { readonly type: string; readonly [key: string]: unknown };

/** One property to set. */
export type NotionChange = {
	readonly name: string;
	/** What goes under the property's name in the request. */
	readonly body: Record<string, unknown>;
	/** Whether the property of a page Notion gave has this value. */
	holds(property: NotionProperty): boolean;
};

type Checked = { readonly ok: true; readonly change: NotionChange } | { readonly ok: false; readonly why: string };
type Sent = { readonly value: unknown; holds(value: unknown): boolean };

/** The most characters Notion takes in one piece of rich text, and the most pieces in one value. */
const TEXT_PIECE = 2_000;
const TEXT_PIECES = 100;
/** How many names a refusal lists, each cut. */
const NAMES_LIMIT = 25;
const NAME_LIMIT = 100;

const RichText = arr(
	obj({ type: opt(str()), plain_text: str(), href: opt(unknown()), annotations: opt(unknown()) }, { open: true }),
);
const richTextShape = compile(RichText);
/**
 * Whether Notion's rich text is only its words: no formatting, and no link but one that reads as its own address. Other
 * rich text doesn't say what it was made of, so it never shows that a certain text was written.
 */
export const isPlainText = (richText: unknown): richText is Static<typeof RichText> =>
	richTextShape.check(richText) &&
	richText.every(({ type = "text", plain_text, href, annotations }) => {
		const { color = "default", ...styles } = (annotations ?? {}) as { color?: unknown };
		return (
			type === "text" &&
			(href === undefined || href === null || href === plain_text) &&
			color === "default" &&
			!Object.values(styles).includes(true)
		);
	});

const OptionsConfig = compile(obj({ options: arr(obj({ id: str(), name: str() }, { open: true })) }, { open: true }));
const Chosen = compile(nullable(obj({ id: str() }, { open: true })));
const ChosenList = compile(arr(obj({ id: str() }, { open: true })));
const DateValue = compile(nullable(obj({ start: str(), end: opt(nullable(str())) }, { open: true })));

/** Names as a list, the first of them when there are many. */
function listed(names: readonly string[]): string {
	if (names.length === 0) return "none";
	const more = names.length - NAMES_LIMIT;
	const shown = names.slice(0, NAMES_LIMIT).map((name) => quoted(cut(name, NAME_LIMIT)));
	return `${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** `text` in pieces Notion takes, none of them splitting a character in two. */
function pieces(text: string): string[] {
	const all: string[] = [];
	for (let at = 0; at < text.length; ) {
		let end = Math.min(at + TEXT_PIECE, text.length);
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last < 0xdc00) end--;
		all.push(text.slice(at, end));
		at = end;
	}
	return all;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** When a date, or a date and time with its offset, is, in epoch milliseconds; undefined when it isn't one that exists. */
function instant(text: string): number | undefined {
	const day = DATE.test(text) ? text : DATE_TIME.exec(text)?.[1];
	if (day === undefined) return undefined;
	const midnight = new Date(`${day}T00:00:00Z`);
	// A day past the month's end reads as one of the next month.
	if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return undefined;
	const at = Date.parse(text);
	return Number.isNaN(at) ? undefined : at;
}
/** The same day, or the same moment whatever its offset: Notion gives a time back in its own form. */
const sameTime = (a: string, b: string) =>
	DATE.test(a) === DATE.test(b) && instant(a) !== undefined && instant(a) === instant(b);

/** What makes a value of each type Otto sets, or a string that says what the type takes. */
const MAKE: Record<string, (value: NotionValue, property: NotionProperty) => Sent | string> = {
	title: text,
	rich_text: text,
	number: (value) =>
		value === null || typeof value === "number" ? exactly(value) : "takes a number, or null to empty it.",
	checkbox: (value) => (typeof value === "boolean" ? exactly(value) : "takes true or false."),
	url: line,
	email: line,
	phone_number: line,
	select: (value, property) => (value === null ? oneOption(null) : option(value, property, ", or null to empty it")),
	status: (value, property) => option(value, property, ""),
	multi_select: (value, property) => {
		const names = value === null ? [] : value;
		if (!Array.isArray(names)) return "takes a list with the names of all its options, or [] to empty it.";
		const ids: string[] = [];
		for (const name of names as readonly string[]) {
			const found = optionId(name, property);
			if ("why" in found) return found.why;
			if (!ids.includes(found.id)) ids.push(found.id);
		}
		return {
			value: ids.map((id) => ({ id })),
			holds: (now) =>
				ChosenList.check(now) && now.length === ids.length && ids.every((id) => now.some((one) => one.id === id)),
		};
	},
	date: (value) => {
		if (value === null) return exactly(null);
		const range = typeof value === "string" ? { start: value } : value;
		const takes =
			"takes a date (2027-01-31) or a time with its offset (2027-01-31T09:00:00+01:00), or {start, end} with two of " +
			"the same kind in order, or null to empty it.";
		if (typeof range !== "object" || !("start" in range)) return takes;
		const { start } = range;
		const end = range.end ?? undefined;
		const from = instant(start);
		if (from === undefined) return takes;
		if (end !== undefined) {
			const to = instant(end);
			if (to === undefined || to < from || DATE.test(start) !== DATE.test(end)) return takes;
		}
		return {
			value: { start, ...(end === undefined ? {} : { end }) },
			holds: (now) => {
				if (!DateValue.check(now) || now === null || !sameTime(now.start, start)) return false;
				const until = now.end ?? undefined;
				return end === undefined || until === undefined ? end === until : sameTime(until, end);
			},
		};
	},
};

function exactly(value: string | number | boolean | null): Sent {
	return { value, holds: (now) => now === value };
}

/** A whole rich text value, as plain words: what it replaces loses its formatting. */
function text(value: NotionValue): Sent | string {
	if (value !== null && typeof value !== "string") return "takes a text, or null to empty it.";
	const words = (value ?? "").replace(/\r\n?/g, "\n").toWellFormed();
	const parts = pieces(words);
	if (parts.length > TEXT_PIECES) {
		return `takes a text of at most ${(TEXT_PIECE * TEXT_PIECES).toLocaleString("en-US")} characters.`;
	}
	return {
		value: parts.map((content) => ({ type: "text", text: { content } })),
		holds: (now) => isPlainText(now) && now.map((part) => part.plain_text).join("") === words,
	};
}

/** A text on one line (a web address, an email address, a phone number). */
function line(value: NotionValue): Sent | string {
	if (value !== null && typeof value !== "string") return "takes a text, or null to empty it.";
	return exactly(value?.trim() || null);
}

function oneOption(id: string | null): Sent {
	return {
		value: id === null ? null : { id },
		holds: (now) => Chosen.check(now) && (now?.id ?? null) === id,
	};
}

function option(value: NotionValue, property: NotionProperty, or: string): Sent | string {
	if (typeof value !== "string") return `takes the name of one of its options${or}.`;
	const found = optionId(value, property);
	return "why" in found ? found.why : oneOption(found.id);
}

/**
 * The ID of the option named `name`, just as Notion has it. An option is sent by its ID: Notion may make a new one of a
 * name it doesn't know, even one that was there a moment ago.
 */
function optionId(name: string, property: NotionProperty): { readonly id: string } | { readonly why: string } {
	const config = property[property.type];
	if (!OptionsConfig.check(config)) {
		return { why: "has options that couldn't be checked: Notion's answer wasn't in the expected shape." };
	}
	const found = config.options.find((known) => known.name === name);
	if (found !== undefined) return { id: found.id };
	return {
		why:
			`has no option ${quoted(cut(name, NAME_LIMIT))}, and Otto doesn't make options. It has: ` +
			`${listed(config.options.map((known) => known.name))}.`,
	};
}

/**
 * The change that sets the property `name` to `value`, or why it can't be made. `known` are the properties there are, and
 * `inDatabase` whether they are a database's: a page outside one has only its title.
 */
export function notionChange(
	name: string,
	value: NotionValue,
	known: Readonly<Record<string, NotionProperty>>,
	inDatabase: boolean,
): Checked {
	const called = quoted(cut(name, NAME_LIMIT));
	const property = Object.hasOwn(known, name) ? known[name] : undefined;
	if (property === undefined) {
		const names = listed(Object.keys(known));
		return {
			ok: false,
			why: inDatabase
				? `no_such_property: this page's database has no property ${called}. It has: ${names}.`
				: `no_such_property: this page isn't in a database, so it has no property ${called}: only its title, ${names}, can be set.`,
		};
	}
	const { type } = property;
	const make = Object.hasOwn(MAKE, type) ? MAKE[type] : undefined;
	if (make === undefined) {
		return { ok: false, why: `unsupported_type: the property ${called} is of type ${type}, which Otto doesn't set.` };
	}
	const sent = make(value, property);
	if (typeof sent === "string") return { ok: false, why: `bad_value: the property ${called} (${type}) ${sent}` };
	return {
		ok: true,
		change: {
			name,
			body: { [type]: sent.value },
			holds: (now) => now.type === type && sent.holds(now[type]),
		},
	};
}
