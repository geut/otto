// What the TUI draws, as lines: Otto's Conversation (its newest lines that fit), the answer streaming in, the
// output of the tools Otto is running, the open Needs you items, and the prompt. Pure, so it is tested without a terminal.

import { DEFAULT_NAME } from "@otto/core/character";
import {
	FACTORY_HEADING,
	JUDGMENT_HEADLINE,
	literal,
	NEEDS_YOU_HEADLINE,
	needsYouText,
	SNAPSHOT_LABEL,
} from "@otto/core/conversation";
import stringWidth from "string-width";

export type ScreenLine = { readonly id: string; readonly who: "owner" | "otto"; readonly text: string };

/** An open Needs you: the section above the Conversation shows its ID and decision, `/show` all of it. */
export type ScreenNeedsYou = {
	readonly id: string;
	readonly decision: string;
	readonly options: readonly string[];
	readonly reasoning: string;
};

/** A tool Otto is running: its name, and what it has written so far. */
export type ScreenTool = { readonly name: string; readonly output: string };

/**
 * What shows in place of the Conversation, from `page` (each page the rows the Conversation would have): the open Needs
 * you items in full (`/show`: one, by its ID, or all), or `reply`, Otto's reply to an `/audit` or
 * `/factory` line.
 */
export type ScreenShow = { readonly page: number } & ({ readonly id?: string } | { readonly reply: string });

/** What the owner is typing, and a note about the last say (why it failed). */
export type ScreenState = { input: string; note?: string; failures?: readonly string[]; show?: ScreenShow };

export type ScreenInput = ScreenState & {
	/** Whether the bridge's view of the Conversation is live (false while the TUI's link to the bridge loads). */
	readonly live: boolean;
	/** Whether the bridge reaches Otto, and since when (ms since the epoch); undefined until the view is live. */
	readonly reach?: { readonly state: "connecting" | "up" | "down"; readonly since: number };
	readonly entries: readonly ScreenLine[];
	readonly answering: boolean;
	readonly answer: string;
	/** The open Needs you items, oldest first (none by default). */
	readonly needsYou?: readonly ScreenNeedsYou[];
	/** The tools Otto is running, with their output so far (none by default). */
	readonly runningTools?: readonly ScreenTool[];
	/** Otto's name, in the header and on its lines ("Otto" by default). */
	readonly name?: string;
};

export type ScreenOptions = {
	readonly columns: number;
	readonly rows: number;
	readonly accent?: (text: string) => string;
	readonly muted?: (text: string) => string;
	/** Draws a time of `reach.since`: the local `HH:MM:SS` by default. */
	readonly time?: (at: number) => string;
};

const clock = (at: number) => new Date(at).toTimeString().slice(0, 8);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The most rows the open Needs you items take under their title (the last one counts those left out). */
const NEEDS_YOU_ROWS = 3;

/** The least and the most columns a said line's label takes, without the space after it. */
const LABEL_MIN = 4;
const LABEL_MAX = 12;

/** Who said a line, as its first row starts, and the indent of the rows under it: all as wide. */
type Labels = { readonly owner: string; readonly otto: string; readonly indent: string };

/** The labels for Otto's `name`: a long name is cut to `LABEL_MAX` columns, or to a quarter of a narrow pane. */
function labelsFor(name: string, width: number): Labels {
	const most = Math.max(LABEL_MIN, Math.min(LABEL_MAX, Math.floor(width / 4)));
	const otto = cut(name === DEFAULT_NAME ? "otto" : name, most);
	const columns = Math.max(LABEL_MIN, stringWidth(otto)) + 1;
	const pad = (text: string) => text + " ".repeat(columns - stringWidth(text));
	return { owner: pad("you"), otto: pad(otto), indent: pad("") };
}

/** Wrap at grapheme boundaries without exceeding the terminal's display width. */
function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	for (const line of literal(text).split("\n")) {
		let row = "";
		let columns = 0;
		for (const { segment } of graphemes.segment(line)) {
			const size = stringWidth(segment);
			if (columns + size > width && row !== "") {
				out.push(row);
				row = "";
				columns = 0;
			}
			row += segment;
			columns += size;
		}
		out.push(row);
	}
	return out;
}

/** User text on one row: its line breaks show as `^J`. */
const row = (text: string) => literal(text).replaceAll("\n", "^J");

/** One row, cut with `…` when wider than `width`. */
function cut(text: string, width: number): string {
	const rows = wrap(row(text), width);
	return rows.length > 1 ? `${wrap(rows[0] ?? "", width - 1)[0] ?? ""}…` : (rows[0] ?? "");
}

function tail(text: string, width: number): string {
	const parts = Array.from(graphemes.segment(text), ({ segment }) => segment);
	let start = parts.length;
	let columns = 0;
	while (start > 0) {
		const size = stringWidth(parts[start - 1] ?? "");
		if (columns + size > width) break;
		columns += size;
		start -= 1;
	}
	return parts.slice(start).join("");
}

/** One said line: its label on the first row, the rest indented under it. */
function said(who: ScreenLine["who"], text: string, width: number, labels: Labels): string[] {
	const rows = wrap(text, Math.max(1, width - labels.indent.length));
	return rows.map((row, i) => (i === 0 ? labels[who] : labels.indent) + row);
}

/** A labelled line's block: its rows, how many of them its label takes, and its label compacted, for a short pane. */
type Block = { rows: string[]; label: number; compact?: string[] };

/**
 * A Snapshot label shortened to what must stay in view: whether the reply is not live or partly live, and the time and
 * age of every part from the Snapshot ("[Partly live; Snapshot as of 14:02 UTC (12 minutes ago)]"), or that there is no
 * Snapshot to answer from.
 */
function compactLabel(label: string): string {
	const kind = label.startsWith("[Partly live") ? "Partly live" : "Not live";
	const ages = [...label.matchAll(/ as of ((?:\d{4}-\d\d-\d\d )?\d\d:\d\d UTC \([^)]*\))/g)].map((match) => match[1]);
	const none = label.includes("there is no Snapshot of") ? "; some parts have no Snapshot" : "";
	return ages.length === 0 ? `[${kind}; no Snapshot]` : `[${kind}; Snapshot as of ${ages.join(", ")}${none}]`;
}

/**
 * One said line's rows, and the rows of its Snapshot label (or of a Needs you's headline) (its first line, when an Otto line has one, or its second
 * after a judgment event's headline): what isn't live and how old it is, which stays in view with any of the line's
 * text. A headline before the label stays with it, whole or compacted.
 */
function block(line: ScreenLine, width: number, labels: Labels): Block {
	const rows = said(line.who, line.text, width, labels);
	if (line.who !== "otto") return { rows, label: 0 };
	const [first = "", second = ""] = line.text.split("\n", 2);
	// A Needs you keeps its headline (its ID and decision) in view with any of its options.
	if (NEEDS_YOU_HEADLINE.test(first)) {
		const head = said("otto", first, width, labels);
		return { rows, label: Math.min(head.length, rows.length - 1), compact: head.slice(0, 1) };
	}
	// A live `/factory` reply keeps when its view was read, as a stale one keeps its label.
	if (FACTORY_HEADING.test(first)) {
		const head = said("otto", first, width, labels);
		return { rows, label: Math.min(head.length, rows.length - 1), compact: head };
	}
	const headed = JUDGMENT_HEADLINE.test(first) && SNAPSHOT_LABEL.test(second);
	const label = headed ? second : first;
	if (!SNAPSHOT_LABEL.test(label)) return { rows, label: 0 };
	const head = headed ? `${first}\n${label}` : label;
	return {
		rows,
		label: Math.min(said("otto", head, width, labels).length, rows.length - 1),
		compact: said("otto", headed ? `${first}\n${compactLabel(label)}` : compactLabel(label), width, labels),
	};
}

/**
 * The newest `room` rows of the blocks. Newer blocks show whole; only the oldest block in view can be cut. When that
 * block is a labelled line cut in its middle, its label takes its top rows instead of its older text, so no answer from
 * the Snapshot shows without its label: whole when it fits above a row of the text, else compacted to its ages. When
 * not even that fits in the rows it has, its text is withheld: the compact label alone when it is the only block in
 * view, else the cut block is left out and the newer ones show.
 */
function newest(blocks: readonly Block[], room: number): string[] {
	const rows = blocks.flatMap((b, i) => b.rows.map((row, at) => ({ row, block: i, at })));
	const shown = rows.slice(Math.max(0, rows.length - room));
	const top = shown[0];
	if (room === 0 || top === undefined) return shown.map(({ row }) => row);
	const cut = blocks[top.block];
	if (cut === undefined || cut.label === 0 || top.at === 0) return shown.map(({ row }) => row);
	// The newer blocks, whole, and the rows left for the cut one above them.
	const newer = shown.filter(({ block }) => block !== top.block).map(({ row }) => row);
	const space = room - newer.length;
	const tail = (from: number, count: number) => cut.rows.slice(Math.max(from, cut.rows.length - count));
	let head: string[];
	if (cut.label < space) {
		head = [...cut.rows.slice(0, cut.label), ...tail(cut.label, space - cut.label)];
	} else {
		const compact = cut.compact ?? [];
		if (compact.length < space) head = [...compact, ...tail(cut.label, space - compact.length)];
		else head = newer.length === 0 ? compact.slice(0, space) : [];
	}
	return [...head, ...newer];
}

/**
 * The running tools in at most `room` rows: each one's name, then the newest rows of its output that fit its share. With
 * fewer rows than tools, the first tools' names.
 */
function running(
	tools: readonly ScreenTool[],
	width: number,
	room: number,
	indent: string,
	muted: (text: string) => string,
): string[] {
	const out: string[] = [];
	const inner = Math.max(1, width - indent.length);
	for (const [i, { name, output }] of tools.entries()) {
		const share = Math.max(1, Math.floor((room - out.length) / (tools.length - i)));
		if (out.length >= room) break;
		out.push(indent + muted(wrap(`running ${name}`.replaceAll("\n", " "), inner)[0] ?? ""));
		if (share === 1 || output === "") continue;
		// Only the last lines can show: the rest of a long output isn't laid out on each draw.
		const lines = output
			.replace(/\r?\n$/, "")
			.split("\n")
			.slice(1 - share);
		out.push(
			...wrap(lines.join("\n"), inner)
				.slice(1 - share)
				.map((row) => indent + row),
		);
	}
	return out;
}

export function screen(input: ScreenInput, options: ScreenOptions): string[] {
	const accent = options.accent ?? ((text) => text);
	const muted = options.muted ?? ((text) => text);
	const width = Math.max(10, options.columns);
	const time = options.time ?? clock;
	const reach = input.reach?.state ?? "connecting";
	// Otto out of reach outranks answering: what the view shows is the last the bridge saw, not live.
	const status = !input.live
		? "connecting…"
		: reach === "down"
			? `Otto can't be reached since ${time(input.reach?.since ?? 0)}; trying again…`
			: reach === "connecting"
				? "reaching Otto…"
				: input.answering
					? "answering…"
					: "";
	// The header wraps to the width rather than running off it, so the outage and its time always show in full.
	const name = input.name ?? DEFAULT_NAME;
	const labels = labelsFor(name, width);
	const title = cut(name, width);
	const [first = "", ...more] = wrap(`${title}${status === "" ? "" : ` · ${status}`}`, width);
	const header = [accent(title) + muted(first.slice(title.length)), ...more.map((row) => muted(row))];

	const blocks = input.entries.map((line) => block(line, width, labels));
	if (input.answering && reach === "up") {
		blocks.push(block({ id: "answer", who: "otto", text: input.answer === "" ? "…" : input.answer }, width, labels));
	}
	if (input.live && reach === "up" && blocks.length === 0)
		blocks.push({ rows: [muted("Say something to Otto.")], label: 0 });

	// Within the width too, so no row wraps on its own and pushes the header off the top: the note wraps, and the prompt
	// shows the end of what is being typed.
	const typed = row(input.input);
	const prompt = `> ${tail(typed, width - 2)}`;
	const short = (text: string) => cut(text, width);
	// The open Needs you items stay in view under the header, whatever the Conversation shows: a row saying how many and
	// how to answer, then one row per item (its ID and decision, cut with `…`), at most `NEEDS_YOU_ROWS`; items that
	// don't fit are counted on a last row. The section takes at most half the rows between the header and the prompt,
	// so the newest of the Conversation (an answer's acknowledgment, Otto carrying on) always keeps the other half.
	const open = input.needsYou ?? [];
	const between = Math.max(0, options.rows - header.length - 1 - 1);
	const sectionRoom = Math.min(1 + NEEDS_YOU_ROWS, Math.floor(between / 2));
	const section: string[] = [];
	if (open.length > 0 && sectionRoom > 0) {
		// The last known items, while the view isn't live: as the entries, not what Otto has now.
		const stale = !input.live || reach !== "up" ? " (not live)" : "";
		const heading = `Needs you · ${open.length} open${stale} · /show [id] · /answer <id> <n>`;
		section.push(accent(short(heading)));
		const rows = sectionRoom - 1;
		const shown = open.length > rows ? Math.max(0, rows - 1) : open.length;
		for (const item of open.slice(0, shown)) section.push(short(`  ${item.id} ${JSON.stringify(item.decision)}`));
		if (shown < open.length && rows > 0) section.push(muted(short(`  +${open.length - shown} more (/show)`)));
	}
	// The header, the open items and the prompt always show; the note gets at most the rows left between them (its
	// start, cut with `…`), and history what is left after the note. So nothing scrolls the outage off the top.
	const noteRoom = Math.max(0, options.rows - header.length - 1 - 1 - section.length);
	const failures = input.failures ?? [];
	let note = input.note ? wrap(row(input.note), width) : [];
	if (failures.length > 0) {
		// Give each failed submission a row before spending space on its full diagnostic.
		const visible = failures.length > noteRoom ? Math.max(0, noteRoom - 1) : failures.length;
		note = failures.slice(0, visible).map(short);
		if (visible < failures.length && noteRoom > 0) note.push(short(`+${failures.length - visible} failed`));
	}
	if (note.length > noteRoom) {
		note = note.slice(0, noteRoom);
		const last = note.length - 1;
		if (last >= 0) note[last] = `${wrap(note[last] ?? "", width - 1)[0] ?? ""}…`;
	}
	const footer = [...note, prompt];
	// The newest lines that fit between the header (all its rows), the open Needs you items and the footer.
	const room = Math.max(0, options.rows - header.length - 1 - footer.length - section.length);
	const conversation = () => {
		// The running tools go below the answer, in the rows the Conversation leaves free, or in half of them when it leaves
		// fewer: a long output doesn't push what the owner asked, or Otto's words, out of view.
		const tools = input.answering && reach === "up" ? (input.runningTools ?? []) : [];
		const said = blocks.reduce((rows, { rows: more }) => rows + more.length, 0);
		const toolRows = running(tools, width, Math.max(Math.floor(room / 2), room - said), labels.indent, muted);
		return [...newest(blocks, room - toolRows.length), ...toolRows];
	};
	const shown =
		(input.show === undefined ? undefined : showing(input.show, open, width, room, labels, muted)) ?? conversation();
	return [...header, "", ...section, ...shown, ...footer];
}

/** The open Needs you `id`, or all of them, in full. */
function needsYouRows(
	id: string | undefined,
	open: readonly ScreenNeedsYou[],
	width: number,
	labels: Labels,
): string[] {
	const items = id === undefined ? open : open.filter((item) => item.id === id);
	if (items.length === 0)
		return wrap(id === undefined ? "No Needs you is open." : `Needs you ${id} isn't open.`, width);
	return items.flatMap((item, i) => [
		...(i === 0 ? [] : [""]),
		...said("otto", needsYouText({ ...item, options: [...item.options] }), width, labels),
	]);
}

/**
 * What `show` shows in the Conversation's rows: the reply it holds, or the open Needs you items it names (one, or all),
 * each whole with its decision, numbered options, Otto's reasoning and how to answer. It shows a page of `room` rows at
 * a time from the top. A reply that starts with how fresh it is (a Snapshot label, or when a Factory view was read) keeps
 * that at the top of every page, whole or compacted. The last row of each page says where it is and what Enter does.
 * Undefined once past the last page, or when the pane is too short for how fresh the reply is and a row of it: the
 * Conversation shows, which never shows such a reply without its label.
 */
function showing(
	show: ScreenShow,
	open: readonly ScreenNeedsYou[],
	width: number,
	room: number,
	labels: Labels,
	muted: (text: string) => string,
): string[] | undefined {
	const reply = "reply" in show ? block({ id: "reply", who: "otto", text: show.reply }, width, labels) : undefined;
	const all = "reply" in show ? (reply?.rows ?? []) : needsYouRows(show.id, open, width, labels);
	const label = reply?.label ?? 0;
	const rows = all.slice(label);
	// A row of each page says where it is, when the pane has a row to spare for it.
	const space = Math.max(1, room > 1 ? room - 1 : room);
	const head = label < space ? all.slice(0, label) : (reply?.compact ?? []);
	if (head.length >= space) return undefined;
	const per = space - head.length;
	const pages = Math.ceil(rows.length / per);
	if (show.page >= pages) return undefined;
	const body = rows.slice(show.page * per, (show.page + 1) * per);
	if (room <= 1) return body.slice(0, room);
	const next = show.page + 1 < pages ? "Enter for more" : "Enter goes back";
	const where = pages > 1 ? `Page ${show.page + 1} of ${pages} · ${next}` : next;
	return [...head, ...body, muted(wrap(where, width)[0] ?? "")];
}
