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

/** The source of each body, which its nodes don't hold whole when it has links: those show only their labels. */
const sources = new WeakMap<HTMLElement, string>();
export function keepSource(body: HTMLElement, source: string): void {
	sources.set(body, source);
}

/** Whether the browser lays out the text of `body` by its swapped glyphs (Chromium), or by the ones before (WebKit). */
function laidOutSwapped(body: HTMLElement): boolean {
	const probe = document.createElement("span");
	probe.textContent = "# A heading";
	probe.style.position = "absolute";
	body.append(probe);
	const swapped = probe.getBoundingClientRect().width;
	probe.className = "plain";
	const plain = probe.getBoundingClientRect().width;
	probe.remove();
	// A heading is drawn about 1.3 times as wide; WebKit lays it out some hundredths wider.
	return swapped > plain * 1.15;
}

/**
 * How wide the widest line of `body` is drawn: each line as laid out, its texts measured with the font's swaps. On the
 * way, a text before a link gets the room it is drawn in but wasn't laid out in (WebKit), or it would be drawn over the link.
 */
function drawnWidth(body: HTMLElement): number {
	// What the DOM itself reports as too wide (Chromium's long words).
	let widest = body.scrollWidth;
	if (canvas === null) return widest;
	const { fontFamily, fontSize, lineHeight } = getComputedStyle(body);
	canvas.font = `${fontSize} ${fontFamily}`;
	const sameLine = Number.parseFloat(lineHeight) / 2;
	const range = document.createRange();
	// The body's text nodes, and where each is in its text. Links and plain marks are drawn as measured (see `app.css`).
	const nodes: { text: Text; from: number; to: number; plain: boolean; piece?: HTMLElement }[] = [];
	const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	let shown = "";
	for (let text = walker.nextNode() as Text | null; text !== null; text = walker.nextNode() as Text | null) {
		const from = shown.length;
		shown += text.data;
		const parent = text.parentElement as HTMLElement;
		const piece = parent.matches(".piece") ? parent : undefined;
		if (piece) piece.style.marginRight = "";
		nodes.push({ text, from, to: shown.length, plain: parent !== body && !piece, ...(piece && { piece }) });
	}
	const top = (at: number) => {
		const node = nodes.find(({ to }) => at < to);
		if (node === undefined) return 0;
		range.setStart(node.text, at - node.from);
		range.setEnd(node.text, at - node.from + 1);
		return range.getBoundingClientRect().top;
	};
	/** How wide the browser takes the text of `node` from `first` to `last`, on one laid-out line, to be. */
	const laidOut = ({ text, from }: { text: Text; from: number }, first: number, last: number) => {
		range.setStart(text, first - from);
		range.setEnd(text, last - from);
		return range.getBoundingClientRect().width;
	};
	/** How wide the laid-out line from `start` to `end` is drawn. The font shapes each of its nodes on its own. */
	const lineWidth = (start: number, end: number) => {
		let width = 0;
		for (const node of nodes) {
			const [first, last] = [Math.max(start, node.from), Math.min(end, node.to)];
			if (first >= last) continue;
			width += node.plain ? laidOut(node, first, last) : canvas.measureText(shown.slice(first, last)).width;
		}
		return width;
	};
	const needsRoom = nodes.some(({ piece }) => piece) && !laidOutSwapped(body);
	/** Keeps room after the first piece that ends on the laid-out line and is drawn wider than laid out: what follows moves. */
	const makeRoom = (start: number, end: number) => {
		if (!needsRoom) return false;
		for (const node of nodes) {
			if (node.piece === undefined || node.piece.style.marginRight !== "" || node.to <= start || node.to > end)
				continue;
			const first = Math.max(start, node.from);
			const over = canvas.measureText(shown.slice(first, node.to)).width - laidOut(node, first, node.to);
			if (over <= SLACK_PX / 2) continue;
			node.piece.style.marginRight = `${over}px`;
			return true;
		}
		return false;
	};
	let start = 0;
	for (const row of shown.split("\n")) {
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
			if (makeRoom(start, end)) continue;
			widest = Math.max(widest, lineWidth(start, start + shown.slice(start, end).trimEnd().length));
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
 * works, and one that no padding fits is drawn raw. So is one whose source the font would
 * misread: the swaps can't be turned off for a part of a text node. `writing`: the bodies are still being written.
 */
export function fitBodies(bodies: Iterable<HTMLElement>, writing = false): void {
	for (const body of bodies) {
		body.classList.remove(RAW);
		body.style.paddingRight = "";
		for (const piece of body.querySelectorAll<HTMLElement>(".piece")) piece.style.marginRight = "";
		if (misread(sources.get(body) ?? body.textContent, writing)) {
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
				for (const piece of body.querySelectorAll<HTMLElement>(".piece")) piece.style.marginRight = "";
				body.classList.add(RAW);
				break;
			}
			room = Math.min(room * (box / drawn), box * (last ?? 1));
			body.style.paddingRight = `${Math.ceil(box - room)}px`;
		}
	}
}
