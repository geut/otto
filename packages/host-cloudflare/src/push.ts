// The host's side of push notifications that needs no Cloudflare import, so Node's unit tests run it.
import type { OttoPrincipal } from "@otto/core";
import { type AccessEnv, accessConfig, type Caller } from "./access.ts";

/**
 * The VAPID `sub` (RFC 8292) Otto signs its pushes with: the owner's email as `mailto:`, else the `https:` origin the
 * owner reaches Otto at, else none. Apple's push service refuses a push without one.
 */
export function vapidSubject(ownerEmail: string | undefined, origin: string | undefined): string | undefined {
	const email = ownerEmail?.trim() ?? "";
	if (email !== "") return `mailto:${email}`;
	return origin?.startsWith("https:") ? origin : undefined;
}

/**
 * Who a Chord link is to Otto's host: the owner for the owner's Access login, the bridge for its service token
 * (`otto tui`). Local development without Access (`OTTO_LOCAL_DEV`) has no logins to tell apart: everyone there is
 * the owner, as nothing checks them anyway.
 */
export function chordPrincipal(caller: Caller, env: AccessEnv): OttoPrincipal {
	if (caller.role === "owner" || "local" in accessConfig(env)) return { kind: "owner" };
	return { kind: "bridge" };
}
