import { describe, expect, it } from "vitest";
import { clockIn } from "../src/times.ts";

const at = (iso: string) => Date.parse(iso);
/** Some versions of ICU put a narrow no-break space before AM and PM. */
const plain = (text: string) => text.replace(/\u202f/g, " ");

describe("a line's time", () => {
	it("is worded in the owner's time zone and language, compact and exact", () => {
		const moment = at("2026-12-31T19:02:05Z");
		const newYork = clockIn("America/New_York", "en-US").time(moment);
		expect(newYork.datetime).toBe("2026-12-31T19:02:05.000Z");
		expect(newYork.short).toBe("2:02 PM");
		expect(plain(newYork.exact)).toBe("Dec 31, 2026, 2:02:05 PM GMT-5");
		const kolkata = clockIn("Asia/Kolkata", "en-GB").time(moment);
		expect(kolkata.short).toBe("0:32");
		expect(kolkata.exact).toBe("1 Jan 2027, 0:32:05 GMT+5:30");
	});

	it("tells the two passes of the hour the clocks go back over apart", () => {
		const clock = clockIn("America/New_York", "en-US");
		const exact = (iso: string) => plain(clock.time(at(iso)).exact);
		expect(exact("2026-11-01T05:30:00Z")).toBe("Nov 1, 2026, 1:30:00 AM GMT-4");
		expect(exact("2026-11-01T06:30:00Z")).toBe("Nov 1, 2026, 1:30:00 AM GMT-5");
	});
});

describe("the days of the Conversation", () => {
	const clock = clockIn("America/New_York", "en-US");
	const now = at("2026-03-09T16:00:00Z");
	const starts = (lines: { at?: number }[], as = clock) =>
		[...as.days(lines, now)].map(([i, { day, label }]) => [i, day, label]);

	it("start at the first line of each local day", () => {
		// Local midnight is 04:00 UTC from March 8, when summer time starts, and 05:00 UTC before.
		const lines = [
			{ at: at("2026-03-07T12:00:00Z") },
			{ at: at("2026-03-08T04:59:59Z") },
			{ at: at("2026-03-08T05:00:00Z") },
			{ at: at("2026-03-09T03:59:59Z") },
			{ at: at("2026-03-09T04:00:00Z") },
			{ at: at("2026-03-09T15:00:00Z") },
		];
		expect(starts(lines)).toEqual([
			[0, "2026-03-07", "Saturday, March 7, 2026"],
			[2, "2026-03-08", "Yesterday"],
			[4, "2026-03-09", "Today"],
		]);
		// The same lines, where the owner's days are others.
		expect(starts(lines, clockIn("UTC", "en-US")).map(([i]) => i)).toEqual([0, 1, 3]);
	});

	it("leave out lines without a time, which never start one", () => {
		const today = at("2026-03-09T15:00:00Z");
		expect(starts([{}, { at: today }, {}, { at: today }, {}])).toEqual([[1, "2026-03-09", "Today"]]);
		expect(starts([{}, {}])).toEqual([]);
		expect(starts([])).toEqual([]);
	});
});
