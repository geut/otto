// When the phone holds its Chord link: only while the app is in the foreground (ADR-0001). Any open Chord link keeps
// Otto's object awake, so the app closes its link as soon as the page is hidden (another app, the home screen, the
// screen locked), put away (`pagehide`) or frozen, so the object sees the close and can hibernate, and links again once
// the page is visible. Pure over the page's events, so Node's unit tests drive it with fakes.

/** What the lifecycle drives: `PhoneLink`'s `link` and `unlink`. */
export type Linkable = { link(): void; unlink(): void };

/** The events it listens to: `visibilitychange`, `freeze` and `resume` on the document, `pageshow` and `pagehide` on the window. */
type Events = {
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
};

export type Page = {
	readonly document: Events & { readonly visibilityState: string };
	readonly window: Events;
};

/**
 * Links `phone` while `page` is visible and unlinks it otherwise: now, then on each change. Never links while the page
 * is hidden. Returns a function that stops following the page (the link is left as it is).
 */
export function linkInForeground(phone: Linkable, page: Page): () => void {
	const { document, window } = page;
	const follow = () => (document.visibilityState === "visible" ? phone.link() : phone.unlink());
	const away = () => phone.unlink();
	const listeners: Array<[Events, string, () => void]> = [
		[document, "visibilitychange", follow],
		[document, "resume", follow],
		[document, "freeze", away],
		[window, "pageshow", follow],
		[window, "pagehide", away],
	];
	for (const [target, type, listener] of listeners) target.addEventListener(type, listener);
	follow();
	return () => {
		for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
	};
}

/**
 * What the app says about whether Otto can be reached: nothing while linked; `time` words `since` (the page's clock, in
 * the owner's own time zone).
 */
export function reachText(
	state: { readonly reach: "connecting" | "up" | "down" | "logged_out"; readonly since: number },
	time: (at: number) => string,
): string {
	if (state.reach === "up") return "";
	if (state.reach === "connecting") return "Linking to Otto…";
	if (state.reach === "logged_out") {
		return "Your login ended. Log in again to link to Otto; the Conversation is as of then.";
	}
	return `Otto can't be reached since ${time(state.since)}. Trying again; the Conversation is as of then.`;
}
