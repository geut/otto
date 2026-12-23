import { describe, expect, it } from "vitest";
import type { Caller } from "../src/access.ts";
import { alarmTime, digestDue, EXPIRED, isExpired, resetDue, socketDue } from "../src/expiry.ts";

const now = 1_000_000;
const recheck = 60_000;
const bridge = (expiresAt: number | null): Caller => ({ role: "bridge", expiresAt });
const owner = (expiresAt: number | null): Caller => ({ role: "owner", expiresAt });
const yes = () => true;
const no = () => false;

describe("isExpired", () => {
	it("is expired from the login's end on", () => {
		expect(isExpired(bridge(now - 1), now)).toBe(true);
		expect(isExpired(bridge(now), now)).toBe(true);
		expect(isExpired(owner(now - 60_000), now)).toBe(true);
	});

	it("isn't before the login's end", () => {
		expect(isExpired(bridge(now + 1), now)).toBe(false);
	});

	it("never is without an end (local development) or without a caller", () => {
		expect(isExpired(bridge(null), now)).toBe(false);
		expect(isExpired(undefined, now)).toBe(false);
	});
});

describe("socketDue", () => {
	it("is the login's end while it hasn't come, without asking whether the socket may close", () => {
		expect(socketDue(bridge(now + 5_000), now, () => expect.unreachable(), recheck)).toBe(now + 5_000);
	});

	it("is now once the login has ended and the socket may close: a due close is never postponed", () => {
		expect(socketDue(bridge(now - 1), now, yes, recheck)).toBe(now);
		expect(socketDue(owner(now), now, yes, recheck)).toBe(now);
	});

	it("is a recheck later when the bridge keeps its expired socket open for now", () => {
		expect(socketDue(bridge(now - 1), now, no, recheck)).toBe(now + recheck);
	});

	it("is nothing for a login without an end, or no caller", () => {
		expect(socketDue(bridge(null), now, yes, recheck)).toBeUndefined();
		expect(socketDue(undefined, now, yes, recheck)).toBeUndefined();
	});
});

describe("alarmTime", () => {
	it("is the Harness's wake-up when no socket is due", () => {
		expect(alarmTime(now + 60_000, [])).toBe(now + 60_000);
		expect(alarmTime(now + 60_000, [undefined])).toBe(now + 60_000);
		expect(alarmTime(undefined, [undefined])).toBeUndefined();
	});

	it("is the earliest socket due when that comes before the Harness's wake-up", () => {
		expect(alarmTime(now + 60_000, [now + 5_000, now + 3_000])).toBe(now + 3_000);
	});

	it("is the Harness's wake-up (sleep or heartbeat) when that comes first", () => {
		expect(alarmTime(now + 60_000, [now + 7_200_000])).toBe(now + 60_000);
	});

	it("is a socket's due when the Harness needs nothing", () => {
		expect(alarmTime(undefined, [now + 7_200_000])).toBe(now + 7_200_000);
	});

	it("keeps a socket whose login already ended due now, even when the Harness sets its wake-up later", () => {
		const due = socketDue(bridge(now - 1), now, yes, recheck);
		expect(alarmTime(now + 60_000, [due])).toBe(now);
	});
});

describe("resetDue", () => {
	const midnight = Date.UTC(2026, 11, 19);
	const morning = Date.UTC(2026, 11, 18, 10);

	it("is the ledger's midnight while that is ahead", () => {
		expect(resetDue(morning, midnight)).toBe(midnight);
		expect(resetDue(midnight - 1, midnight)).toBe(midnight);
	});

	it("is now when the ledger's midnight has passed and it hasn't moved on: re-arming after midnight skips nothing", () => {
		expect(resetDue(midnight + 1_000, midnight)).toBe(midnight + 1_000);
		expect(resetDue(midnight + 3_600_000, midnight)).toBe(midnight + 3_600_000);
	});

	it("is the next 00:00 UTC before Otto has read its ledger", () => {
		expect(resetDue(morning, undefined)).toBe(midnight);
		expect(resetDue(midnight, undefined)).toBe(midnight + 86_400_000);
	});

	it("is as far from now as the budget's clock is from its midnight, when that clock runs ahead (tests)", () => {
		expect(resetDue(now, midnight, midnight - 2_000 - now)).toBe(now + 2_000);
		expect(resetDue(now, undefined, midnight - 2_000 - now)).toBe(now + 2_000);
	});

	it("keeps an idle object's alarm no later than the next 00:00 UTC, and leaves earlier dues first", () => {
		const at = Date.UTC(2026, 11, 18, 10);
		// Idle: no Harness wake-up and no socket due; the day's end is the alarm.
		expect(alarmTime(undefined, [undefined, resetDue(at, midnight)])).toBe(midnight);
		// A heartbeat or a login's end before midnight comes first.
		expect(alarmTime(at + 60_000, [resetDue(at, midnight)])).toBe(at + 60_000);
		expect(alarmTime(undefined, [at + 5_000, resetDue(at, midnight)])).toBe(at + 5_000);
		// A Harness sleep past midnight waits behind it.
		expect(alarmTime(midnight + 3_600_000, [resetDue(at, midnight)])).toBe(midnight);
		// Armed again just after midnight, before the ledger moved on: at once, not tomorrow's midnight.
		const late = midnight + 500;
		expect(alarmTime(undefined, [resetDue(late, midnight)])).toBe(late);
	});
});

describe("digestDue", () => {
	const nine = Date.UTC(2026, 11, 18, 9);

	it("is the Digest's time on the alarm's clock, now once it has passed, and nothing with no schedule", () => {
		expect(digestDue(nine - 5_000, nine)).toBe(nine);
		expect(digestDue(nine + 5_000, nine)).toBe(nine + 5_000);
		expect(digestDue(now, nine, nine - 2_000 - now)).toBe(now + 2_000);
		expect(digestDue(now, undefined)).toBeUndefined();
	});

	it("shares the idle alarm with the budget's reset: the earliest of the two", () => {
		const midnight = Date.UTC(2026, 11, 19);
		const dues = (at: number, due: number) => [resetDue(at, midnight), digestDue(at, due)];
		expect(alarmTime(undefined, dues(nine - 5_000, nine))).toBe(nine);
		expect(alarmTime(undefined, dues(nine + 5_000, nine + 86_400_000))).toBe(midnight);
	});
});

it("closes with an application code naming the expired Access login", () => {
	expect(EXPIRED.code).toBeGreaterThanOrEqual(4000);
	expect(EXPIRED.code).toBeLessThan(5000);
	expect(EXPIRED.reason).toMatch(/Access login .* expired/);
});
