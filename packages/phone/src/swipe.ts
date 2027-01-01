// A left swipe on the Conversation shows when each line arrived: the lines follow the finger, up to the width of a
// column of times at their right, and go back once it lifts. What a drag is, and how far the lines are, is pure, so
// Node's unit tests run it. A rightward drag is left alone.

/** How far a finger moves, in pixels, before its drag has a direction. */
export const SLOP = 8;
/** A finger that stays put this long, in milliseconds, is pressing (it selects text, or opens a link's menu). */
export const PRESS_MS = 500;

/**
 * What a finger that moved by `dx` and `dy`, `ms` after it came down, is doing: `undecided` within the slop, then for
 * good either `swipe` (mostly leftward) or `other`, which is the browser's (a scroll, a press) or nothing.
 */
export function dragKind(dx: number, dy: number, ms: number): "undecided" | "swipe" | "other" {
	if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return "undecided";
	return -dx > Math.abs(dy) && ms < PRESS_MS ? "swipe" : "other";
}

/**
 * How far left the lines are, in pixels, in a swipe that moved by `dx`: as far as the finger went past the slop, from
 * where they were (`from`), and never right of their place nor past the column's `width`.
 */
export const slideBy = (dx: number, from: number, width: number) => Math.min(width, Math.max(0, from - dx - SLOP));

/** How far the lines were as a drag became a swipe, and how far they go. */
type Swipe = { readonly from: number; readonly width: number };

type Drag = {
	readonly pointer: number;
	readonly x: number;
	readonly y: number;
	readonly at: number;
	/** Set once it is one. */
	swipe?: Swipe;
};

/** Shows the times (`.arrived`) in `lines`, which scroll in `conversation`, while a finger swipes left on it. */
export function showTimesOnSwipe(conversation: HTMLElement, lines: HTMLElement): void {
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
	let drag: Drag | undefined;
	/** Whether the last finger to come down swiped: its end taps nothing. */
	let swiped = false;
	/** The lines on their way back. */
	let back: Animation | undefined;

	const hide = () => {
		back = undefined;
		conversation.classList.remove("swiped");
	};
	/** Where the lines are now, also on their way back. */
	const slid = () => -new DOMMatrix(getComputedStyle(lines).transform).m41;
	const start = (of: Drag): Swipe => {
		const from = slid();
		back?.cancel();
		back = undefined;
		conversation.classList.add("swiped");
		const swipe = { from, width: lines.querySelector<HTMLElement>(".arrived")?.offsetWidth ?? 0 };
		of.swipe = swipe;
		swiped = true;
		// The line under the finger may be drawn again meanwhile.
		conversation.setPointerCapture(of.pointer);
		return swipe;
	};
	const release = () => {
		const was = drag?.swipe;
		drag = undefined;
		if (was === undefined) return;
		const from = slid();
		lines.style.transform = "";
		if (from === 0 || reducedMotion.matches) return hide();
		back = lines.animate([{ transform: `translateX(${-from}px)` }, { transform: "translateX(0)" }], {
			duration: 300,
			easing: "cubic-bezier(0.32, 0.72, 0, 1)",
		});
		back.onfinish = hide;
	};

	conversation.addEventListener("pointerdown", (event) => {
		// Before all else: a mouse pressed during a swipe is primary too, and takes nothing from the finger.
		if (event.pointerType !== "touch") return;
		// A second finger: a pinch, not a swipe.
		if (!event.isPrimary) return release();
		swiped = false;
		drag = undefined;
		// In a page zoomed in, a drag moves over the page; in a text field, the caret.
		if ((window.visualViewport?.scale ?? 1) > 1.01) return;
		if (event.target instanceof Element && event.target.closest("input, textarea") !== null) return;
		drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp };
	});
	conversation.addEventListener("pointermove", (event) => {
		if (drag?.pointer !== event.pointerId) return;
		const dx = event.clientX - drag.x;
		let { swipe } = drag;
		if (swipe === undefined) {
			const kind = dragKind(dx, event.clientY - drag.y, event.timeStamp - drag.at);
			if (kind === "undecided") return;
			if (kind === "other") {
				drag = undefined;
				return;
			}
			swipe = start(drag);
		}
		lines.style.transform = `translateX(${-slideBy(dx, swipe.from, swipe.width)}px)`;
	});
	for (const event of ["pointerup", "pointercancel"] as const) {
		conversation.addEventListener(event, ({ pointerId }) => {
			if (drag?.pointer === pointerId) release();
		});
	}
	// Beside `touch-action`, as iOS may still start a scroll in a swipe that turns up or down. A scroll is never held.
	conversation.addEventListener(
		"touchmove",
		(event) => {
			if (drag?.swipe !== undefined && event.cancelable) event.preventDefault();
		},
		{ passive: false },
	);
	// Without this, a swipe that ends on the link or button it started on may also click it.
	conversation.addEventListener(
		"touchend",
		(event) => {
			if (swiped && event.cancelable) event.preventDefault();
		},
		{ passive: false },
	);
}
