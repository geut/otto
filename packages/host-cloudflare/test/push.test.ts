import { describe, expect, it } from "vitest";
import { chordPrincipal, vapidSubject } from "../src/push.ts";

describe("the VAPID subject", () => {
	it("is the owner's email as mailto:, else Otto's https: origin, else none", () => {
		expect(vapidSubject(" owner@example.com ", "https://otto.example.com")).toBe("mailto:owner@example.com");
		expect(vapidSubject(undefined, "https://otto.example.com")).toBe("https://otto.example.com");
		expect(vapidSubject("", "https://otto.example.com")).toBe("https://otto.example.com");
		expect(vapidSubject(undefined, "http://127.0.0.1:8787")).toBeUndefined();
		expect(vapidSubject(undefined, undefined)).toBeUndefined();
	});
});

describe("the principal of a Chord link", () => {
	const access = {
		ACCESS_ISSUER: "https://team.cloudflareaccess.com",
		ACCESS_AUD: "aud",
		OTTO_OWNER_EMAIL: "owner@example.com",
		OTTO_BRIDGE_CLIENT_ID: "otto-bridge.access",
	};

	it("is the owner for the owner's login and the bridge for its service token, behind Access", () => {
		expect(chordPrincipal({ role: "owner", expiresAt: 1 }, access)).toEqual({ kind: "owner" });
		expect(chordPrincipal({ role: "bridge", expiresAt: 1 }, access)).toEqual({ kind: "bridge" });
	});

	it("is the owner in local development without Access, where nobody is checked", () => {
		expect(chordPrincipal({ role: "bridge", expiresAt: null }, { OTTO_LOCAL_DEV: "true" })).toEqual({ kind: "owner" });
	});
});
