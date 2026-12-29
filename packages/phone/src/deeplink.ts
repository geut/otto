// The app opened at a Needs you (`/?needs-you=<id>`, what its notification's tap opens): which Needs you, and what the
// page does with it once Otto's Conversation is live: mark that Needs you's line, or say it was already answered or
// dismissed, or that its line is older than the lines shown. Pure, so Node's unit tests run it.
import { NEEDS_YOU_HEADLINE, NEEDS_YOU_PARAM, type NeedsYouOpen, needsYouText } from "@otto/core/conversation";
import type { Line } from "./view.ts";

/** The Needs you a URL opens the app at; undefined for any other URL. */
export function deepLinkOf(url: string): string | undefined {
	try {
		const id = new URL(url, "http://otto.invalid").searchParams.get(NEEDS_YOU_PARAM)?.trim();
		return id === undefined || id === "" ? undefined : id;
	} catch {
		return undefined;
	}
}

/** `url` (path, query and hash) without its Needs you: what the page's URL becomes once the deep link is used. */
export function withoutDeepLink(url: string): string {
	const parsed = new URL(url, "http://otto.invalid");
	parsed.searchParams.delete(NEEDS_YOU_PARAM);
	return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** The ID of the Needs you an Otto line shows (its headline), if it shows one. */
export function needsYouLineId(line: Line): string | undefined {
	if (line.who !== "otto") return undefined;
	return NEEDS_YOU_HEADLINE.exec(line.text.split("\n", 1)[0] ?? "")?.[1];
}

/** Whether `line` is the one Otto wrote for the open Needs you `item`, not another text of Otto's headed like it. */
export const isLineOf = (line: Line, item: NeedsYouOpen) => line.who === "otto" && line.text === needsYouText(item);

/** How a Needs you that isn't open was closed, as Otto said; `not_found` is one Otto doesn't know. */
export type ClosedAs = "answered" | "dismissed" | "not_found";

/**
 * What the page does with the deep link to the Needs you `id`, given the Conversation's lines and its open Needs you
 * items as Otto serves them (undefined until Otto said them), and how it was closed (undefined until Otto said that):
 * - `wait`: not known yet (the Conversation isn't live, or Otto hasn't said how it was closed): the ID stays in the URL;
 * - `line`: it is open and its line is shown: mark that line (`lineId`), scroll to it and focus its controls;
 * - `answered`, `dismissed`, `not_found`: it isn't open: say which, and show the Conversation;
 * - `older`: it is open, but its line is older than the lines shown: say so, and offer its controls there.
 */
export type DeepLinkAction =
	| { readonly kind: "wait" }
	| { readonly kind: "line"; readonly lineId: string }
	| { readonly kind: ClosedAs }
	| { readonly kind: "older" };

export function deepLinkAction(
	id: string,
	conversation: {
		readonly live: boolean;
		readonly entries: readonly Line[];
		readonly open?: readonly NeedsYouOpen[];
		readonly closed?: ClosedAs;
	},
): DeepLinkAction {
	if (!conversation.live || conversation.open === undefined) return { kind: "wait" };
	const item = conversation.open.find((each) => each.id === id);
	if (item === undefined) return { kind: conversation.closed ?? "wait" };
	// Open, so the Conversation has its line: no lines yet means they haven't arrived.
	if (conversation.entries.length === 0) return { kind: "wait" };
	// The newest line for it: there is one per Needs you.
	const line = conversation.entries.findLast((entry) => isLineOf(entry, item));
	return line === undefined ? { kind: "older" } : { kind: "line", lineId: line.id };
}

/** What the page says for a deep link it can't mark; "" for one it marks. */
export function deepLinkText(id: string, action: DeepLinkAction): string {
	switch (action.kind) {
		case "answered":
			return `Needs you ${id} was already answered. Here is the Conversation.`;
		case "dismissed":
			return `Dismissed: Needs you ${id} was closed without an answer. Here is the Conversation.`;
		case "not_found":
			return `Otto doesn't know a Needs you ${id}. Here is the Conversation.`;
		case "older":
			return `Needs you ${id} is still open, but older than the lines shown here. Answer it below.`;
		default:
			return "";
	}
}
