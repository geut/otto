import { describe, expect, it } from "vitest";
import type { Caller } from "../src/access.ts";
import { alarmTime, EXPIRED, isExpired, socketDue } from "../src/expiry.ts";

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

it("closes with an application code naming the expired Access login", () => {
	expect(EXPIRED.code).toBeGreaterThanOrEqual(4000);
	expect(EXPIRED.code).toBeLessThan(5000);
	expect(EXPIRED.reason).toMatch(/Access login .* expired/);
});
