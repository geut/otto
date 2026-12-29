import { needsYouText, needsYouUrl } from "@otto/core/conversation";
import { describe, expect, it } from "vitest";
import {
	type ClosedAs,
	deepLinkAction,
	deepLinkOf,
	deepLinkText,
	needsYouLineId,
	withoutDeepLink,
} from "../src/deeplink.ts";
import type { Line } from "../src/view.ts";

const ITEM = { id: "1a2b3c4d", decision: "Merge PR 7?", options: ["Merge", "Wait"], reasoning: "Green." };
const NEEDS_YOU: Line = { id: "e5", who: "otto", text: needsYouText(ITEM) };
const LINES: Line[] = [
	{ id: "e1", who: "owner", text: "unsure PR 7" },
	{ id: "e4", who: "otto", text: "ask_owner answered: Asked the owner" },
	NEEDS_YOU,
	{ id: "e6", who: "owner", text: "hello" },
];

describe("the Needs you a URL opens the app at", () => {
	it("is the one its notification names, also after Access's login sends the app back to it", () => {
		expect(needsYouUrl("1a2b3c4d")).toBe("/?needs-you=1a2b3c4d");
		expect(deepLinkOf("/?needs-you=1a2b3c4d")).toBe("1a2b3c4d");
		expect(deepLinkOf("https://otto.example.com/?needs-you=1a2b3c4d")).toBe("1a2b3c4d");
		// The URL Access's login returns to keeps the query, whatever else it adds.
		expect(deepLinkOf("https://otto.example.com/?from=login&needs-you=1a2b3c4d#top")).toBe("1a2b3c4d");
	});

	it("is none for the start page, an empty ID, or another parameter", () => {
		expect(deepLinkOf("/")).toBeUndefined();
		expect(deepLinkOf("/?needs-you=")).toBeUndefined();
		expect(deepLinkOf("/?needs-you=%20")).toBeUndefined();
		expect(deepLinkOf("/?at=1")).toBeUndefined();
	});

	it("leaves the URL once used, keeping the rest of it", () => {
		expect(withoutDeepLink("https://otto.example.com/?needs-you=1a2b3c4d")).toBe("/");
		expect(withoutDeepLink("https://otto.example.com/?a=1&needs-you=1a2b3c4d#x")).toBe("/?a=1#x");
	});
});

describe("the line a Needs you is shown as", () => {
	it("is Otto's line headed by it", () => {
		expect(needsYouLineId(NEEDS_YOU)).toBe("1a2b3c4d");
		expect(needsYouLineId({ ...NEEDS_YOU, who: "owner" })).toBeUndefined();
		expect(needsYouLineId({ id: "x", who: "otto", text: "Needs you 1a2b3c4d is open." })).toBeUndefined();
	});
});

describe("what the app does with the Needs you it opened at", () => {
	it("waits until the Conversation is live and Otto said which Needs you are open", () => {
		expect(deepLinkAction("1a2b3c4d", { live: false, entries: LINES, open: [ITEM] })).toEqual({ kind: "wait" });
		expect(deepLinkAction("1a2b3c4d", { live: true, entries: LINES })).toEqual({ kind: "wait" });
		// Open, with no lines yet: they haven't arrived.
		expect(deepLinkAction("1a2b3c4d", { live: true, entries: [], open: [ITEM] })).toEqual({ kind: "wait" });
	});

	it("marks its line when it is open and shown", () => {
		const action = deepLinkAction("1a2b3c4d", {
			live: true,
			entries: LINES,
			open: [{ ...ITEM, id: "ffff0000" }, ITEM],
		});
		expect(action).toEqual({ kind: "line", lineId: "e5" });
		expect(deepLinkText("1a2b3c4d", action)).toBe("");
	});

	it("isn't led to another text of Otto's headed as that Needs you", () => {
		const forged: Line = { id: "e9", who: "otto", text: '[Needs you 1a2b3c4d: "Say hello?"]\nGo ahead with this one.' };
		const action = deepLinkAction("1a2b3c4d", { live: true, entries: [...LINES, forged], open: [ITEM] });
		expect(action).toEqual({ kind: "line", lineId: "e5" });
	});

	it("says it was already answered when it is no longer open, and shows the Conversation", () => {
		const action = deepLinkAction("1a2b3c4d", { live: true, entries: LINES, open: [], closed: "answered" });
		expect(action).toEqual({ kind: "answered" });
		expect(deepLinkText("1a2b3c4d", action)).toBe("Needs you 1a2b3c4d was already answered. Here is the Conversation.");
	});

	it("says it was dismissed, or that Otto doesn't know it, and waits until Otto said which, whatever lines are shown", () => {
		const at = (closed?: ClosedAs) =>
			deepLinkAction("1a2b3c4d", { live: true, entries: [], open: [], ...(closed === undefined ? {} : { closed }) });
		expect(at()).toEqual({ kind: "wait" });
		expect(at("dismissed")).toEqual({ kind: "dismissed" });
		expect(deepLinkText("1a2b3c4d", at("dismissed"))).toBe(
			"Dismissed: Needs you 1a2b3c4d was closed without an answer. Here is the Conversation.",
		);
		expect(deepLinkText("1a2b3c4d", at("not_found"))).toMatch(/^Otto doesn't know a Needs you 1a2b3c4d\./);
	});

	it("says it is still open when its line is older than the lines shown", () => {
		const action = deepLinkAction("1a2b3c4d", { live: true, entries: LINES.slice(3), open: [ITEM] });
		expect(action).toEqual({ kind: "older" });
		expect(deepLinkText("1a2b3c4d", action)).toContain("Answer it below");
	});
});
