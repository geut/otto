// The links in what Otto writes: a body split into its text and its complete `[label](http(s)://…)` links. Everything
// else stays text as written: other targets, images, titles, bare URLs, raw HTML, and whatever is in code. Pure, so
// Node's unit tests run it.

/** A part of a body: text as written or, with a `url` (always `http:` or `https:`), a link whose label is `text`. */
export type BodyPart = { readonly text: string; readonly url?: string };

/** What may come before a fence on its line: a quote's or a list item's marks. */
const PREFIX = String.raw`(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*`;
/** An HTML tag, whose attributes may hold anything. */
const TAG = String.raw`</?[a-z][a-z\d-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>${"`"}]+))?)*\s*/?>`;
/** The tags whose block ends only where one of them closes, and those whose block ends at a blank line (CommonMark's). */
const RAW_TAGS = "(?:pre|script|style|textarea)";
const BLOCK_TAGS =
	"(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)";
/** What starts a block of raw HTML, even right after a paragraph's line. */
const HTML_START = String.raw`<(?:${RAW_TAGS}(?=[\s>]|$)|/?${BLOCK_TAGS}(?=\s|/?>|$)|!--|\?|![a-z]|!\[CDATA\[)`;
const END = "(?![^])";
/** What starts something new on a line, after its quotes' marks: a pair of backticks or of brackets doesn't reach over it. */
const BLOCK_START = new RegExp(
	String.raw`[ \t]*(?:\n|[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|\||${"`{3}"}|~{3}|${HTML_START})`,
	"iy",
);
const LINE_PREFIX = new RegExp(PREFIX, "y");
const QUOTES = /[ \t>]*/y;

/** Whether the line after the line end at `eol` starts something new, rather than going on with the same paragraph. */
function endsBlock(body: string, eol: number): boolean {
	const prefix = (pattern: RegExp, at: number) => {
		pattern.lastIndex = at;
		return pattern.exec(body)?.[0] ?? "";
	};
	const quotes = (text: string) => text.split(">").length;
	const next = prefix(QUOTES, eol + 1);
	const line = prefix(LINE_PREFIX, eol === 0 ? 0 : body.lastIndexOf("\n", eol - 1) + 1);
	// A deeper quote is a new one; at the same depth, or less, the paragraph may go on.
	if (quotes(next) > quotes(line)) return true;
	BLOCK_START.lastIndex = eol + 1 + next.length;
	return BLOCK_START.test(body);
}

/** Where the paragraph (or the like) that `from` is in ends. */
function blockEnd(body: string, from: number): number {
	let eol = body.indexOf("\n", from);
	while (eol !== -1 && !endsBlock(body, eol)) eol = body.indexOf("\n", eol + 1);
	return eol === -1 ? body.length : eol;
}

/** What decides where links are, in the order tried at each place. */
const TOKEN = new RegExp(
	[
		// A whole code fence, or what there is of it.
		String.raw`^${PREFIX}(?<fence>${"`{3,}(?![^\\n]*`)"}|~{3,})[^\n]*(?:\n(?:[^]*?\n)??[ \t>]*\k<fence>(?:(?<=~)~*|(?<=${"`"})${"`"}*)[ \t]*$|[^]*)`,
		// An escaped character.
		String.raw`\\[!-/:-@[-${"`"}{-~]`,
		"(?<ticks>`+)",
		// A whole block of raw HTML, or what there is of it: to the end of the line that closes it, or to a blank line. A tag
		// not of those above starts one only alone on its line, after a blank one.
		`^${PREFIX}(?:${[
			String.raw`<${RAW_TAGS}(?=[\s>]|$)[^]*?(?:</${RAW_TAGS}>[^\n]*|${END})`,
			String.raw`<!--[^]*?(?:-->[^\n]*|${END})`,
			String.raw`<\?[^]*?(?:\?>[^\n]*|${END})`,
			String.raw`<!\[CDATA\[[^]*?(?:\]\]>[^\n]*|${END})`,
			String.raw`<![a-z][^]*?(?:>[^\n]*|${END})`,
			String.raw`(?:</?${BLOCK_TAGS}(?=\s|/?>|$)|(?<=(?:(?<![^])|^[ \t]*\n)[ \t]*)${TAG}[ \t]*$)[^]*?(?=\n[ \t>]*\n|${END})`,
		].join("|")})`,
		// A tag or a comment within a line.
		TAG,
		"<!--[^]*?-->",
		String.raw`(?<open>!?\[)`,
		String.raw`(?<close>\])`,
		"(?<eol>\\n)",
	].join("|"),
	"gim",
);

/** The spaces around a title, which may go on to a quote's next line. */
const GAP = String.raw`(?:\s|(?<=\n[ \t>]*)>)`;
/** What may follow a target in its parentheses: a title in quotes or parentheses, then their end; or a start of that. */
const TITLE = new RegExp(
	String.raw`${GAP}+(?:(?:${[
		String.raw`"(?:\\(?:.|$)|[^\\"])*(?:"|$)`,
		String.raw`'(?:\\(?:.|$)|[^\\'])*(?:'|$)`,
		String.raw`\((?:\\(?:.|$)|[^\\()]|\((?:\\(?:.|$)|[^\\()])*(?:\)|$))*(?:\)|$)`,
	].join("|")})${GAP}*)?(?:(?<closed>\))|$)`,
	"sy",
);

/** How deep a target's own parentheses may go, as in other Markdown parsers: without it, many unclosed ones take long. */
const MAX_DEPTH = 32;

/**
 * What is in the parentheses at `at`: its end, and the link target when that is all it holds. With a title, there is
 * only the end: all of it is text, whatever it holds. So it is when not closed but, `writing`, it still may be. Nothing
 * when it can't be a link's.
 */
function targetAt(
	body: string,
	at: number,
	writing: boolean,
	endFrom: (from: number) => number,
): { target?: string; end: number } | undefined {
	let target = "";
	let depth = 0;
	for (let i = at + 1; i < body.length; i++) {
		let char = body[i] as string;
		if (/\s/.test(char)) {
			TITLE.lastIndex = i;
			const title = TITLE.exec(body.slice(0, endFrom(i)));
			if (title === null) return undefined;
			const end = i + title[0].length;
			return title.groups?.closed !== undefined || (writing && end === body.length) ? { end } : undefined;
		}
		if (char < " " || char === "\x7f") return undefined;
		if (char === "\\" && /[!-/:-@[-`{-~]/.test(body[i + 1] ?? "")) char = body[++i] as string;
		else if (char === "(") {
			if (++depth > MAX_DEPTH) return undefined;
		} else if (char === ")" && depth-- === 0) return { target, end: i + 1 };
		target += char;
	}
	return writing ? { end: body.length } : undefined;
}

/** `target` as a URL to open, if it is a whole `http:` or `https:` one. */
function webUrl(target: string): string | undefined {
	if (!/^https?:\/\//i.test(target) || !URL.canParse(target)) return undefined;
	const { protocol, href } = new URL(target);
	return protocol === "http:" || protocol === "https:" ? href : undefined;
}

/**
 * Splits `body` into its text and its links, in order. `writing`: the body is still being written, and a link that may yet
 * turn out to be part of an image or of another link's title is text, so that none shows and then goes.
 */
export function linkParts(body: string, writing = false): BodyPart[] {
	const parts: BodyPart[] = [];
	const addText = (start: number, end: number) => {
		if (start < end) parts.push({ text: body.slice(start, end) });
	};
	let done = 0;
	/** Where the paragraph that `from` is in ends, kept until past it: finding it each time would take long. */
	let end = -1;
	const endFrom = (from: number) => {
		if (from > end) end = blockEnd(body, from);
		return end;
	};
	/**
	 * The brackets still open, innermost last. One around a link or an image isn't a link's (`spent`): links don't nest.
	 * An image's label may hold links, all text once it is an image: `found` and `done` are what there was before it.
	 */
	let open: { at: number; image: boolean; spent: boolean; found: number; done: number }[] = [];
	const dropFrom = (image: { found: number; done: number }) => {
		parts.length = image.found;
		done = image.done;
	};
	TOKEN.lastIndex = 0;
	for (let token = TOKEN.exec(body); token !== null; token = TOKEN.exec(body)) {
		const { ticks, open: opening, close, eol } = token.groups ?? {};
		if (eol !== undefined) {
			if (open.length > 0 && endsBlock(body, token.index)) open = [];
		} else if (opening !== undefined) {
			open.push({ at: token.index, image: opening !== "[", spent: false, found: parts.length, done });
		} else if (ticks !== undefined) {
			// Code ends at as many backticks in the same block; without them, these are just backticks.
			const block = body.slice(TOKEN.lastIndex, endFrom(TOKEN.lastIndex));
			const pair = block.search(new RegExp(`(?<!\`)${ticks}(?!\`)`));
			if (pair !== -1) TOKEN.lastIndex += pair + ticks.length;
		} else if (close !== undefined) {
			const from = open.pop();
			if (from === undefined) continue;
			// An image's label that ends the body: its target may be still to come.
			if (writing && from.image && TOKEN.lastIndex === body.length) dropFrom(from);
			if (body[TOKEN.lastIndex] !== "(" || from.spent) continue;
			for (const around of open) around.spent ||= !around.image;
			const found = targetAt(body, TOKEN.lastIndex, writing, endFrom);
			if (found === undefined) continue;
			TOKEN.lastIndex = found.end;
			if (from.image) dropFrom(from);
			const url = found.target === undefined ? undefined : webUrl(found.target);
			const label = body.slice(from.at + 1, token.index).replace(/\\([[\]])/g, "$1");
			if (from.image || url === undefined || label.trim() === "") continue;
			addText(done, from.at);
			parts.push({ text: label, url });
			done = found.end;
		}
	}
	// An image's label not closed yet: it may still become one.
	const image = writing ? open.find((bracket) => bracket.image) : undefined;
	if (image !== undefined) dropFrom(image);
	addText(done, body.length);
	return parts;
}

/** A part as the page draws it: `plain` text is drawn without the font's swaps, as links are. */
export type DrawnPart = BodyPart & { readonly plain?: true };

/** Code, a run of marks that go in pairs, or, in a text that doesn't start its row, what would start a list or a heading. */
const PAIRED = /`+[^`]+`+|\*+|~~|(?<![\p{L}\d])_+|_+(?![\p{L}\d])/gu;
const ROW_START = /^[ \t]*(?:[-+*>]|#{1,6}|\d{1,9}[.)])(?=[ \t])/;

/** Where `text`, a piece of a row beside a link, has marks the font would misread, as it is shaped without the rest. */
function strayMarks(text: string, startsRow: boolean): { from: number; to: number }[] {
	const start = ROW_START.exec(text)?.[0].length ?? 0;
	const stray = startsRow || start === 0 ? [] : [{ from: 0, to: start }];
	let open: { mark: string; from: number; to: number }[] = [];
	for (const { 0: mark, index: from } of text.matchAll(PAIRED)) {
		if (from < start || mark.startsWith("`")) continue;
		const pair = open.findLastIndex((other) => other.mark === mark);
		if (pair === -1) open.push({ mark, from, to: from + mark.length });
		else open = open.toSpliced(pair, 1);
	}
	return [...stray, ...open];
}

/**
 * `parts` as drawn. The font shapes the texts on each side of a link on their own, so a mark whose pair is over the link
 * (`**[label](…)**`) would style the rest of its row, and a dash after a link would look like a list's: those are plain.
 */
export function drawnParts(parts: readonly BodyPart[]): DrawnPart[] {
	return parts.flatMap((part, i): DrawnPart[] => {
		const { text, url } = part;
		if (url !== undefined) return [part];
		const stray: { from: number; to: number }[] = [];
		const rowEnd = text.indexOf("\n");
		const first = rowEnd === -1 ? text : text.slice(0, rowEnd);
		const lastAt = text.lastIndexOf("\n") + 1;
		const [afterLink, beforeLink] = [i > 0, i < parts.length - 1];
		if (afterLink) stray.push(...strayMarks(first, false));
		if (beforeLink && !(afterLink && lastAt === 0)) {
			const marks = strayMarks(text.slice(lastAt), true);
			stray.push(...marks.map(({ from, to }) => ({ from: from + lastAt, to: to + lastAt })));
		}
		const drawn: DrawnPart[] = [];
		let done = 0;
		for (const { from, to } of stray) {
			if (done < from) drawn.push({ text: text.slice(done, from) });
			drawn.push({ text: text.slice(from, to), plain: true });
			done = to;
		}
		if (done < text.length) drawn.push({ text: text.slice(done) });
		return drawn;
	});
}
