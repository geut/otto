// What the TUI draws, as lines: Otto's Conversation (its newest lines that fit), the answer streaming in, and the
// prompt. Pure, so it is tested without a terminal.

import stringWidth from "string-width";

export type ScreenLine = { readonly id: string; readonly who: "owner" | "otto"; readonly text: string };

/** What the owner is typing, and a note about the last say (why it failed). */
export type ScreenState = { input: string; note?: string; failures?: readonly string[] };

export type ScreenInput = ScreenState & {
	/** Whether the bridge's view of the Conversation is live (false while the TUI's link to the bridge loads). */
	readonly live: boolean;
	/** Whether the bridge reaches Otto, and since when (ms since the epoch); undefined until the view is live. */
	readonly reach?: { readonly state: "connecting" | "up" | "down"; readonly since: number };
	readonly entries: readonly ScreenLine[];
	readonly answering: boolean;
	readonly answer: string;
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

const LABEL = { owner: "you  ", otto: "otto " } as const;
const INDENT = "     ";

/**
 * `text` as literal characters for the terminal: line breaks stay, a tab becomes spaces, and every other control
 * character (C0, DEL, C1: escape sequences included) is shown in caret notation (`^[`) or as `�`, so text said to
 * or by Otto can never move the cursor, erase or restyle what the renderer draws.
 */
export function literal(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
	return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (char) => {
		const code = char.charCodeAt(0);
		if (char === "\t") return "    ";
		if (code < 0x20) return `^${String.fromCharCode(code + 64)}`;
		if (code === 0x7f) return "^?";
		return "\ufffd";
	});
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
function said(who: ScreenLine["who"], text: string, width: number): string[] {
	return wrap(text, Math.max(1, width - LABEL[who].length)).map((row, i) => (i === 0 ? LABEL[who] : INDENT) + row);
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
	const [first = "", ...more] = wrap(`Otto${status === "" ? "" : ` · ${status}`}`, width);
	const header = [accent("Otto") + muted(first.slice(4)), ...more.map((row) => muted(row))];

	const body = input.entries.flatMap((line) => said(line.who, line.text, width));
	if (input.answering && reach === "up") body.push(...said("otto", input.answer === "" ? "…" : input.answer, width));
	if (input.live && reach === "up" && body.length === 0) body.push(muted("Say something to Otto."));

	// User-supplied line breaks in notices and the prompt show as `^J`.
	const row = (text: string) => literal(text).replaceAll("\n", "^J");
	// Within the width too, so no row wraps on its own and pushes the header off the top: the note wraps, and the prompt
	// shows the end of what is being typed.
	const typed = row(input.input);
	const prompt = `> ${tail(typed, width - 2)}`;
	// The header and the prompt always show; the note gets at most the rows left between them (its start, cut with `…`),
	// and history what is left after the note. So nothing scrolls the outage and its time off the top.
	const noteRoom = Math.max(0, options.rows - header.length - 1 - 1);
	const failures = input.failures ?? [];
	const short = (text: string) => {
		const rows = wrap(row(text), width);
		return rows.length > 1 ? `${wrap(rows[0] ?? "", width - 1)[0] ?? ""}…` : (rows[0] ?? "");
	};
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
	// The newest lines that fit between the header (all its rows) and the footer.
	const room = Math.max(0, options.rows - header.length - 1 - footer.length);
	return [...header, "", ...body.slice(Math.max(0, body.length - room)), ...footer];
}
