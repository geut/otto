import { describe, expect, it } from "vitest";
import { linkInForeground, reachText } from "../src/foreground.ts";

/** A page whose events the test fires, and a phone that records what it was asked. */
function fake(visibilityState = "visible") {
	const listeners = new Map<string, Set<() => void>>();
	const target = (prefix: string) => ({
		addEventListener: (type: string, listener: () => void) => {
			const key = `${prefix}:${type}`;
			listeners.set(key, (listeners.get(key) ?? new Set()).add(listener));
		},
		removeEventListener: (type: string, listener: () => void) =>
			void listeners.get(`${prefix}:${type}`)?.delete(listener),
	});
	const document = { ...target("document"), visibilityState };
	const calls: string[] = [];
	const phone = { link: () => void calls.push("link"), unlink: () => void calls.push("unlink") };
	const fire = (key: string, visibility?: string) => {
		if (visibility !== undefined) document.visibilityState = visibility;
		for (const listener of listeners.get(key) ?? []) listener();
	};
	return { page: { document, window: target("window") }, phone, calls, fire, listeners };
}

describe("linking only in the foreground", () => {
	it("links at once when the page opens visible", () => {
		const { page, phone, calls } = fake("visible");
		linkInForeground(phone, page);
		expect(calls).toEqual(["link"]);
	});

	it("doesn't link when the page opens hidden, nor while it stays hidden", () => {
		const { page, phone, calls, fire } = fake("hidden");
		linkInForeground(phone, page);
		fire("document:visibilitychange", "hidden");
		fire("document:freeze");
		fire("window:pagehide");
		expect(calls).not.toContain("link");
	});

	it("unlinks when the page is hidden, put away or frozen, and links again once it is visible", () => {
		const { page, phone, calls, fire } = fake("visible");
		linkInForeground(phone, page);
		fire("document:visibilitychange", "hidden");
		expect(calls.at(-1)).toBe("unlink");
		fire("document:visibilitychange", "visible");
		expect(calls.at(-1)).toBe("link");
		fire("window:pagehide");
		expect(calls.at(-1)).toBe("unlink");
		fire("window:pageshow");
		expect(calls.at(-1)).toBe("link");
		fire("document:freeze", "hidden");
		expect(calls.at(-1)).toBe("unlink");
		// Resumed but still hidden: no link.
		fire("document:resume");
		expect(calls.at(-1)).toBe("unlink");
		fire("document:visibilitychange", "visible");
		expect(calls.at(-1)).toBe("link");
	});

	it("a page shown again from the back-forward cache, but hidden, doesn't link", () => {
		const { page, phone, calls, fire } = fake("visible");
		linkInForeground(phone, page);
		fire("window:pagehide", "hidden");
		fire("window:pageshow");
		expect(calls).toEqual(["link", "unlink", "unlink"]);
	});

	it("stops following the page", () => {
		const { page, phone, calls, fire, listeners } = fake("visible");
		const stop = linkInForeground(phone, page);
		stop();
		fire("document:visibilitychange", "hidden");
		expect(calls).toEqual(["link"]);
		expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
	});
});

describe("what the app says about reaching Otto", () => {
	const time = (at: number) => `t${at}`;
	it("says nothing while linked, and that it is linking", () => {
		expect(reachText({ reach: "up", since: 1 }, time)).toBe("");
		expect(reachText({ reach: "connecting", since: 1 }, time)).toBe("Linking to Otto…");
	});

	it("says the owner's login ended, not that Otto can't be reached", () => {
		const text = reachText({ reach: "logged_out", since: 42 }, time);
		expect(text).toBe("Your login ended. Log in again to link to Otto; the Conversation is as of then.");
		expect(text).not.toContain("can't be reached");
	});

	it("says since when Otto can't be reached, and that the lines aren't live", () => {
		expect(reachText({ reach: "down", since: 42 }, time)).toBe(
			"Otto can't be reached since t42. Trying again; the Conversation is as of then.",
		);
	});
});
