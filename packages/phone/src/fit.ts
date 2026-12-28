// Keeps the bodies of Otto's lines inside their box while the Geist Markdown font draws them. The font swaps in wider
// glyphs for Markdown's marks (a heading's are about 1.28 times as wide), and a browser may break lines by the narrower
// ones: WebKit measures each word on its own, before the swaps, and reports those widths from the DOM too; Chromium can
// misplace a break inside a long word. Only the layout is changed here, never the text.

/** The class of a body drawn without the font's swaps, as raw text: its lines then fit as measured. */
const RAW = "raw";
/** The characters that start the font's swaps: a line without any is drawn as measured. */
const MARKS = /[*_`~#[]/;
/** A code fence of tildes: it opens its line, maybe in a list or a quote. (Backticks: see `misread`.) */
const TILDE_FENCE = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*~{3}/m;
/** Code between single backticks, the only backticks the font draws as Markdown means them. */
const CODE = /(?<![`\\])`[^`\n]+`(?!`)/g;
/** A single backtick on the last line, its pair not written yet. */
const OPEN_CODE = /(?<!`)`[^`\n]*$/;

/** Rounding, not overflow. */
const SLACK_PX = 1;
/** Tries to narrow a body by just what it is too wide, then the shares of its box for the last tries, before raw. */
const CLOSE_TRIES = 3;
const LAST_ROOMS = [1 / 1.3, 1 / 1.5];

const canvas = document.createElement("canvas").getContext("2d");

/** How wide the widest line of `body` is drawn: each line as laid out, measured whole, with the font's swaps. */
function drawnWidth(body: HTMLElement): number {
	const text = body.firstChild;
	// What the DOM itself reports as too wide (Chromium's long words).
	let widest = body.scrollWidth;
	if (canvas === null || !(text instanceof Text)) return widest;
	const { fontFamily, fontSize, lineHeight } = getComputedStyle(body);
	canvas.font = `${fontSize} ${fontFamily}`;
	const sameLine = Number.parseFloat(lineHeight) / 2;
	const range = document.createRange();
	const top = (at: number) => {
		range.setStart(text, at);
		range.setEnd(text, at + 1);
		return range.getBoundingClientRect().top;
	};
	let start = 0;
	for (const row of text.data.split("\n")) {
		const rowEnd = start + row.length;
		// The font shapes each laid-out line on its own: find where each ends, by the first character that is lower.
		while (MARKS.test(row) && start < rowEnd) {
			const lineTop = top(start);
			let end = start + 1;
			for (let after = rowEnd; end < after; ) {
				const middle = (end + after) >> 1;
				if (top(middle) - lineTop < sameLine) end = middle + 1;
				else after = middle;
			}
			widest = Math.max(widest, canvas.measureText(text.data.slice(start, end).trimEnd()).width);
			start = end;
		}
		start = rowEnd + 1;
	}
	return widest;
}

/**
 * Whether the font's swaps would misread `text`: they hide some of the backticks of a fence, of a run of them or of one
 * without a pair, and style what is in a fence. While `writing`, code still open at the end is taken for code: its pair
 * is likely to come.
 */
function misread(text: string, writing: boolean): boolean {
	const rest = text.replace(CODE, " ");
	return TILDE_FENCE.test(text) || (writing ? rest.replace(OPEN_CODE, "") : rest).includes("`");
}

/**
 * Fits each of `bodies` (in the page) in its box: one drawn wider breaks its lines earlier, by a padding as small as
 * works, and one that no padding fits is drawn raw. So is one the font would
 * misread: the swaps can't be turned off for a part of a text node. `writing`: the bodies are still being written.
 */
export function fitBodies(bodies: Iterable<HTMLElement>, writing = false): void {
	for (const body of bodies) {
		body.classList.remove(RAW);
		body.style.paddingRight = "";
		if (misread(body.textContent, writing)) {
			body.classList.add(RAW);
			continue;
		}
		const box = body.clientWidth;
		let room = box;
		for (let i = 0; ; i++) {
			const drawn = drawnWidth(body);
			if (drawn <= box + SLACK_PX) break;
			const last = LAST_ROOMS[i - CLOSE_TRIES];
			if (i >= CLOSE_TRIES && last === undefined) {
				body.style.paddingRight = "";
				body.classList.add(RAW);
				break;
			}
			room = Math.min(room * (box / drawn), box * (last ?? 1));
			body.style.paddingRight = `${Math.ceil(box - room)}px`;
		}
	}
}
