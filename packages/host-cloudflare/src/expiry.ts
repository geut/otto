// When a socket's Access login runs out. Access checks a socket only when it opens (ADR-0001), so the object closes
// one whose login has expired: when it takes it, before it sends or handles a message on it, and at its expiry when
// idle (the alarm). Also when the daily budget's UTC day ends. No Cloudflare imports, so it runs under Node's unit tests
// too.
import { nextUtcMidnight } from "@otto/core";
import type { Caller } from "./access.ts";

/** The close for a socket whose login expired. The bridge takes it as an ordinary drop and reconnects through Access. */
export const EXPIRED = { code: 4002, reason: "the Access login that opened this socket has expired" } as const;

/** Whether the caller's login has ended by `now`. A login without an end (local development) never does. */
export function isExpired(caller: Caller | undefined, now: number): boolean {
	return caller?.expiresAt != null && now >= caller.expiresAt;
}

/**
 * When the alarm must come back for one open socket: at its login's end; at once (`now`) if that has passed and the
 * socket may close, so a due close is never postponed; `recheckMs` from now only if it has passed and the socket is
 * kept open for now. `undefined` for a login without an end. `mayClose` is asked only once the login has ended.
 */
export function socketDue(
	caller: Caller | undefined,
	now: number,
	mayClose: () => boolean,
	recheckMs: number,
): number | undefined {
	const end = caller?.expiresAt;
	if (end == null) return undefined;
	if (end > now) return end;
	return mayClose() ? now : now + recheckMs;
}

/**
 * When the alarm must come back for the daily budget's reset, on the alarm's clock (`now`). `reset` is when the budget
 * next needs it, on the budget's clock (Otto's `nextReset()`: the 00:00 UTC ending the ledger's day), which reads
 * `offset` ahead of the alarm's (always 0 but in tests, which move the budget's clock ahead to reach midnight). A reset
 * already past is due at once: a midnight the ledger hasn't moved past is never skipped for the next one. Before Otto has
 * read its ledger (`reset` undefined), the next 00:00 UTC.
 */
export function resetDue(now: number, reset: number | undefined, offset = 0): number {
	return Math.max(now, (reset ?? nextUtcMidnight(now + offset)) - offset);
}

/**
 * When the alarm must come back for the next Digest, on the alarm's clock (`now`). `due` is Otto's `nextDigest()`, on its
 * own clock, which reads `offset` ahead (as for `resetDue`). One already past is due at once: a late or missed time still
 * gets its Digest. `undefined` with no schedule.
 */
export function digestDue(now: number, due: number | undefined, offset = 0): number | undefined {
	return due === undefined ? undefined : Math.max(now, due - offset);
}

/**
 * The earliest of the Harness's wake-up (its sleeps and heartbeat) and the other dues (the sockets' login ends, the
 * budget's day end, the next Digest); `undefined` for no alarm.
 */
export function alarmTime(harnessAt: number | undefined, dues: Iterable<number | undefined>): number | undefined {
	let at = harnessAt;
	for (const due of dues) if (due !== undefined && (at === undefined || due < at)) at = due;
	return at;
}
