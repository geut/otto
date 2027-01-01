// What `notion_edit_content` sends of an edit to a page's Markdown, what it refuses to send, and how a page reads with
// the edit made, so that a look at the page can tell whether it was.

/** Markdown put into a page. `anchor` is a text of the page, for `after` and `before`. */
export type Insert = {
	readonly content: string;
	readonly at: "start" | "end" | "after" | "before";
	readonly anchor?: string | undefined;
};
/** One search-and-replace: `old` is in the page once. */
export type Replacement = { readonly old: string; readonly new: string };
export type ContentEdit =
	| { readonly kind: "insert"; readonly insert: Insert }
	| { readonly kind: "replace"; readonly edits: readonly Replacement[] };

/**
 * Tags of Notion's Markdown that reach past the page's own text: a new one makes a page or a database, moves one here
 * from elsewhere, or changes a block that other pages show.
 */
const REACHING = /<(?:page|database|folder|synced-block(?:-reference)?)(?=[\s/>])[^>]*>?/gi;
const reachingIn = (text: string): string[] => text.match(REACHING) ?? [];

const once = (text: string, part: string) => text.includes(part) && text.indexOf(part) === text.lastIndexOf(part);

/** Why `edit` can't be sent, whatever the page holds; undefined when it can. */
export function wrongEdit(edit: ContentEdit): string | undefined {
	if (edit.kind === "insert") {
		const { content, at, anchor } = edit.insert;
		if (content.trim() === "") return "bad_edit: there is nothing to insert.";
		const anchored = at === "after" || at === "before";
		if (anchored && !anchor?.trim()) return `bad_edit: to insert ${at} a text of the page, give it as the anchor.`;
		if (!anchored && anchor !== undefined) return `bad_edit: an insert at the ${at} of the page takes no anchor.`;
	} else {
		if (edit.edits.length === 0) return "bad_edit: it has no edit to make.";
		if (edit.edits.some((one) => one.old.trim() === "")) return "bad_edit: an edit needs a text to look for.";
		if (edit.edits.some((one) => one.old === one.new)) return "bad_edit: an edit's old and new texts are the same.";
	}
	const pairs = edit.kind === "insert" ? [{ old: "", new: edit.insert.content }] : edit.edits;
	for (const pair of pairs) {
		const kept = reachingIn(pair.old);
		for (const tag of reachingIn(pair.new)) {
			const at = kept.indexOf(tag);
			if (at === -1) {
				return (
					"unsupported_tag: Otto doesn't add <page>, <database>, <folder> or <synced-block> tags, which make or move " +
					"pages, or change others. To link to a page, use a Markdown link. An edit may only keep such a tag as it is."
				);
			}
			kept.splice(at, 1);
		}
	}
	return undefined;
}

/**
 * Whether `edit` takes out all the words the page has now, which is to replace the page, even when what it puts there
 * quotes them: the blocks they were in are gone. To keep a page and add to it is an insert.
 */
export function replacesAll(edit: ContentEdit, markdown: string): boolean {
	if (edit.kind === "insert" || markdown.trim() === "") return false;
	// Notion doesn't say whether it looks in the page as it was, or with the edits before this one made: so do both.
	const taken = new Set<number>();
	let text = markdown;
	/** Where each character of `text` was in the page; -1 for one that an edit put there. */
	let from = Array.from({ length: markdown.length }, (_, index) => index);
	for (const one of edit.edits) {
		for (let at = markdown.indexOf(one.old); at !== -1; at = markdown.indexOf(one.old, at + one.old.length)) {
			for (let index = at; index < at + one.old.length; index++) taken.add(index);
		}
		const at = text.indexOf(one.old);
		if (at === -1) continue;
		const end = at + one.old.length;
		for (const index of from.slice(at, end)) taken.add(index);
		text = text.slice(0, at) + one.new + text.slice(end);
		from = [...from.slice(0, at), ...Array.from({ length: one.new.length }, () => -1), ...from.slice(end)];
	}
	// Something is kept by a line no edit touches, and by what an edited line says still: not by its marks, as a "#".
	let start = 0;
	for (const line of markdown.split("\n")) {
		const left = line
			.split("")
			.filter((_, index) => !taken.has(start + index))
			.join("");
		start += line.length + 1;
		if (left === line ? line.trim() !== "" && !PART.test(line) : SAYS.test(left)) return false;
	}
	// A page of marks alone says nothing to keep: it is replaced once none of it is left.
	return SAYS.test(markdown) || markdown.split("").every((mark, index) => taken.has(index) || mark.trim() === "");
}
/** Anything but spaces and the marks Markdown is written with. An emoji says something. */
const SAYS = /[^\s!-/:-@[-`{-~]/;
/** A line that is only part of the block around it: a code or equation fence, or the rule under a table's header. */
const PART = /^\s*(?:(?:`{3,}|~{3,}|\$\$)[^`]*|\|?[\s:-]*\|[\s|:-]*)$/;

/** The edits that Notion's `no_match` warnings name, each by quoting its old text and no other edit's. */
export function namedIn(messages: readonly string[], edits: readonly Replacement[]): Replacement[] {
	const quotes = (message: string, { old }: Replacement) =>
		[`"${old}"`, JSON.stringify(old), `'${old}'`, `\`${old}\``, `\u201c${old}\u201d`].some((text) =>
			message.includes(text),
		);
	const named = messages.map((message) => edits.filter((one) => quotes(message, one)));
	return [...new Set(named.flatMap((found) => (found.length === 1 ? found : [])))];
}

/** The edit as Notion takes it. Nothing else is ever sent: not `replace_content`, nor leave to delete child pages. */
export function editBody(edit: ContentEdit): Record<string, unknown> {
	if (edit.kind === "insert") {
		const { content, at, anchor } = edit.insert;
		const position = at === "start" || at === "end" ? { type: at } : { type: `${at}_content`, anchor };
		return { type: "insert_content", insert_content: { content, position } };
	}
	const updates = edit.edits.map((one) => ({ old_str: one.old, new_str: one.new }));
	return { type: "update_content", update_content: { content_updates: updates } };
}

/** Without the one newline that may end a page. */
const ended = (markdown: string) => markdown.replace(/\n$/, "");

const NUMBERED = /^\t*\d+[.)] /;
/** Whether a line is a block apart from the one before it with no blank line between: else they can be one paragraph. */
const apart = (before: string, line: string) =>
	/^\t*(?:[-*+] |#{1,6} )/.test(line) || /^#{1,6} /.test(before) || (NUMBERED.test(before) && NUMBERED.test(line));

/** The ways Notion can write two runs of blocks one after the other: it sets the blank line between them its own way. */
function joined(first: string, second: string): string[] {
	if (first === "" || second === "") return [first + second];
	const a = ended(first);
	const tight = apart(a.slice(a.lastIndexOf("\n") + 1), second.split("\n", 1)[0] ?? "");
	return [`${a}\n\n${second}`, ...(tight ? [`${a}\n${second}`] : [])];
}

/** A line that opens code, an equation or a tag, whose later lines may be inside it. */
const HOLDS = /^\s*(?:(?:[-*+]|\d+[.)]) +)*(?:`{3}|~{3}|\$\$|<)/m;

/** How the page's Markdown may read with `edit` made; none when that can't be told. */
function edited(edit: ContentEdit, markdown: string): string[] {
	if (edit.kind === "replace") {
		let text = markdown;
		for (const one of edit.edits) {
			// Notion doesn't say whether it looks in the page as it was, or with the edits before this one made.
			if (!once(markdown, one.old) || !once(text, one.old)) return [];
			text = text.replace(one.old, () => one.new);
		}
		return [text];
	}
	const { content, at, anchor = "" } = edit.insert;
	// An indented block is a child of the one before it, which may not be where it was asked for.
	if (/^\s*[\t ]/.test(content)) return [];
	if (at === "start") return joined(content, markdown);
	if (at === "end") return joined(markdown, content);
	if (!once(markdown, anchor)) return [];
	// Notion places it by the anchor's whole block, children and all. Only one whose block is its line can be told here.
	const text = anchor.trim();
	if (text.includes("\n")) return [];
	const found = markdown.indexOf(anchor) + anchor.indexOf(text);
	const lineStart = markdown.lastIndexOf("\n", found) + 1;
	const lineEnd = markdown.indexOf("\n", found) === -1 ? markdown.length : markdown.indexOf("\n", found);
	const line = markdown.slice(lineStart, lineEnd);
	const above = markdown.slice(0, lineStart);
	const below = markdown.slice(lineEnd);
	if (/^\s/.test(line) || HOLDS.test(above + line)) return [];
	const previous = ended(above).split("\n").at(-1) ?? "";
	const next = below.split("\n")[1] ?? "";
	if (previous.trim() !== "" && !apart(previous, line)) return [];
	if (next.trim() !== "" && !apart(line, next)) return [];
	if (/^\s*[\t ]/.test(below)) return [];
	// Less the blank line that was between the two parts.
	const cutAt = at === "before" ? lineStart : lineEnd;
	const first = markdown.slice(0, cutAt).replace(/\n{1,2}$/, "");
	const second = markdown.slice(cutAt).replace(/^\n{1,2}/, "");
	return joined(first, content).flatMap((part) => joined(part, second));
}

/**
 * Whether a page that read `before` and reads `after` had `edit` made, and nothing else. All whitespace counts, as it can
 * be code or part two paragraphs, but for the blank line around an insert and the page's last newline. Notion writes some
 * Markdown another way than it was sent: such an edit isn't recognized.
 */
export function shows(edit: ContentEdit, before: string, after: string): boolean {
	return ended(before) !== ended(after) && edited(edit, before).some((text) => ended(text) === ended(after));
}
