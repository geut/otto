import { describe, expect, it } from "vitest";
import { dragKind, PRESS_MS, SLOP, slideBy } from "../src/swipe.ts";

describe("what a finger's drag is", () => {
	it("is undecided within the slop, in any direction", () => {
		for (const [dx, dy] of [
			[0, 0],
			[1 - SLOP, 0],
			[SLOP - 1, 0],
			[0, SLOP - 1],
			[1 - SLOP, 1 - SLOP],
		] as const) {
			expect(dragKind(dx, dy, 50)).toBe("undecided");
		}
	});

	it("is a swipe when mostly leftward", () => {
		expect(dragKind(-SLOP, 0, 50)).toBe("swipe");
		expect(dragKind(-20, 15, 50)).toBe("swipe");
		expect(dragKind(-20, -15, 50)).toBe("swipe");
	});

	it("is another when up, down, rightward or as much up as left", () => {
		expect(dragKind(0, -SLOP, 50)).toBe("other");
		expect(dragKind(-15, 20, 50)).toBe("other");
		expect(dragKind(-20, -20, 50)).toBe("other");
		expect(dragKind(SLOP, 0, 50)).toBe("other");
		expect(dragKind(200, 10, 50)).toBe("other");
	});

	it("is another after a press, which selects text", () => {
		expect(dragKind(-20, 0, PRESS_MS - 1)).toBe("swipe");
		expect(dragKind(-20, 0, PRESS_MS)).toBe("other");
		// A finger still in its place may yet be tapping.
		expect(dragKind(0, 0, PRESS_MS)).toBe("undecided");
	});
});

describe("how far a swipe takes the lines", () => {
	it("follows the finger one to one past the slop", () => {
		expect(slideBy(-SLOP, 0, 76)).toBe(0);
		expect(slideBy(-SLOP - 1, 0, 76)).toBe(1);
		expect(slideBy(-SLOP - 40, 0, 76)).toBe(40);
	});

	it("stops at the column's width, and at the lines' own place", () => {
		expect(slideBy(-300, 0, 76)).toBe(76);
		expect(slideBy(120, 0, 76)).toBe(0);
		// No line has a time: nothing to show.
		expect(slideBy(-300, 0, 0)).toBe(0);
	});

	it("goes on from where the lines were, caught on their way back", () => {
		expect(slideBy(-SLOP, 30, 76)).toBe(30);
		expect(slideBy(-SLOP - 10, 30, 76)).toBe(40);
		expect(slideBy(-SLOP + 50, 30, 76)).toBe(0);
	});
});
