import { asOfText } from "@otto/core/age";
import { describe, expect, it } from "vitest";
import { factoryText } from "../src/banner.ts";

const at = Date.parse("2026-12-15T14:02:30.000Z");
const down = (snapshotAt: number | null) => ({ reach: "up" as const, factory: { reachable: false, snapshotAt } });

describe("the factory banner", () => {
	it("says the factory can't be reached, and how old the Snapshot is", () => {
		expect(factoryText(down(at), at + 12 * 60_000)).toBe("The factory can't be reached · Snapshot from 12 minutes ago");
	});

	it("says there is no Snapshot yet rather than an age", () => {
		expect(factoryText(down(null), at)).toBe("The factory can't be reached · no Snapshot yet");
	});

	it("words the age as Otto's Snapshot labels do, growing with the phone's clock", () => {
		for (const later of [0, 59_999, 60_000, 3 * 3_600_000 + 5 * 60_000, 2 * 86_400_000]) {
			const age = /\((.*)\)$/.exec(asOfText(at, at + later))?.[1];
			expect(factoryText(down(at), at + later)).toBe(`The factory can't be reached · Snapshot from ${age}`);
		}
		expect(factoryText(down(at), at + 60_000)).toContain("1 minute ago");
		expect(factoryText(down(at), at + 2 * 60_000)).toContain("2 minutes ago");
	});

	it("never says a Snapshot is from the future (Otto's clock ahead of the phone's)", () => {
		expect(factoryText(down(at), at - 30_000)).toContain("Snapshot from less than a minute ago");
	});

	it("shows nothing while the factory can be reached, before Otto said, or while Otto itself can't be reached", () => {
		expect(factoryText({ reach: "up", factory: { reachable: true, snapshotAt: at } }, at)).toBe("");
		expect(factoryText({ reach: "up" }, at)).toBe("");
		for (const reach of ["connecting", "down", "logged_out"] as const) {
			expect(factoryText({ reach, factory: { reachable: false, snapshotAt: at } }, at)).toBe("");
		}
	});
});
