import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type AccessEnv,
	authorize,
	CALLER_HEADER,
	callerFrom,
	classify,
	JWT_HEADER,
	verifyAccessJwt,
	withCaller,
} from "../src/access.ts";

const issuer = "https://team.cloudflareaccess.com";
const audience = "app-aud-tag";
const env: AccessEnv = {
	ACCESS_ISSUER: issuer,
	ACCESS_AUD: audience,
	OTTO_OWNER_EMAIL: "Owner@Example.com",
	OTTO_BRIDGE_CLIENT_ID: "bridge-client.access",
};
const config = { issuer, audience, ownerEmail: "Owner@Example.com", bridgeClientId: "bridge-client.access" };

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let teamKey: Key;
let strangerKey: Key;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
	const team = await generateKeyPair("RS256");
	teamKey = team.privateKey;
	strangerKey = (await generateKeyPair("RS256")).privateKey;
	const jwk: JWK = { ...(await exportJWK(team.publicKey)), kid: "team-1", alg: "RS256" };
	keys = createLocalJWKSet({ keys: [jwk] });
});

const now = () => Math.floor(Date.now() / 1000);

/** A JWT as Access mints it, with any field overridden. */
function mint(
	claims: JWTPayload,
	{
		key = teamKey,
		iss = issuer,
		aud = audience,
		exp = now() + 3600,
	}: Partial<{ key: Key; iss: string; aud: string; exp: number }> = {},
) {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", kid: "team-1" })
		.setIssuer(iss)
		.setAudience(aud)
		.setIssuedAt()
		.setExpirationTime(exp)
		.sign(key);
}

const bridgeClaims = { common_name: "bridge-client.access", type: "app", sub: "" };
const ownerClaims = { email: "owner@example.com", type: "app", sub: "owner-id" };

const request = (token?: string, init: Record<string, string> = {}) =>
	new Request("https://otto.example.com/bridge", { headers: { ...(token ? { [JWT_HEADER]: token } : {}), ...init } });

describe("verifying the Access JWT", () => {
	it("accepts a JWT the team's key signed for this app", async () => {
		const payload = await verifyAccessJwt(await mint(bridgeClaims), keys, config);
		expect(payload.common_name).toBe("bridge-client.access");
	});

	it.each([
		["signed by a key not in the team's set", { key: "stranger" }, /signature/i],
		["for another audience", { aud: "another-app" }, /aud/],
		["from another issuer", { iss: "https://other.cloudflareaccess.com" }, /iss/],
		["expired", { exp: now() - 60 }, /exp/],
	])("refuses a JWT %s", async (_, override, reason) => {
		const { key, ...rest } = override as { key?: string };
		const token = await mint(bridgeClaims, { ...rest, ...(key ? { key: strangerKey } : {}) });
		await expect(verifyAccessJwt(token, keys, config)).rejects.toThrow(reason);
	});
});

describe("telling the owner from the bridge", () => {
	const exp = now() + 600;

	it("takes the bridge's service token for the bridge, with its login's expiry", () => {
		expect(classify({ ...bridgeClaims, exp }, config)).toEqual({ role: "bridge", expiresAt: exp * 1000 });
	});

	it("takes the owner's email for the owner, ignoring case", () => {
		expect(classify({ ...ownerClaims, email: "OWNER@example.COM", exp }, config)).toEqual({
			role: "owner",
			expiresAt: exp * 1000,
		});
	});

	it.each([
		["another service token", { common_name: "someone-else.access", type: "app" }],
		["another person", { email: "stranger@example.com" }],
		[
			"a person claiming the bridge's client ID too",
			{ email: "owner@example.com", common_name: "bridge-client.access" },
		],
		["neither a person nor a service token", { sub: "x" }],
	])("knows nobody for %s", (_, claims) => {
		expect(classify({ ...claims, exp }, config)).toBeUndefined();
	});
});

describe("authorizing a request", () => {
	it("refuses a request without the Access header with 401", async () => {
		expect(await authorize(request(), env, keys)).toMatchObject({ ok: false, status: 401 });
	});

	it("refuses a JWT that does not verify with 401", async () => {
		const token = await mint(bridgeClaims, { aud: "another-app" });
		expect(await authorize(request(token), env, keys)).toMatchObject({ ok: false, status: 401 });
	});

	it("refuses anyone but the owner and the bridge with 403", async () => {
		const stranger = await mint({ email: "stranger@example.com" });
		expect(await authorize(request(stranger), env, keys)).toMatchObject({ ok: false, status: 403 });
		const otherToken = await mint({ common_name: "other.access", type: "app" });
		expect(await authorize(request(otherToken), env, keys)).toMatchObject({ ok: false, status: 403 });
	});

	it("lets the bridge and the owner through", async () => {
		const bridge = await authorize(request(await mint(bridgeClaims)), env, keys);
		expect(bridge).toMatchObject({ ok: true, caller: { role: "bridge" } });
		const owner = await authorize(request(await mint(ownerClaims)), env, keys);
		expect(owner).toMatchObject({ ok: true, caller: { role: "owner" } });
	});

	it("refuses everything without Access configured, naming what is missing", async () => {
		const refused = await authorize(request(await mint(bridgeClaims)), {}, keys);
		expect(refused).toMatchObject({ ok: false, status: 500 });
		if (refused.ok) throw new Error("let through");
		for (const name of ["ACCESS_ISSUER", "ACCESS_AUD", "OTTO_OWNER_EMAIL", "OTTO_BRIDGE_CLIENT_ID"]) {
			expect(refused.message).toContain(name);
		}
	});

	it("refuses a half-configured Access even with the local-dev flag", async () => {
		const refused = await authorize(request(), { ACCESS_ISSUER: issuer, OTTO_LOCAL_DEV: "true" }, keys);
		expect(refused).toMatchObject({ ok: false, status: 500 });
		if (refused.ok) throw new Error("let through");
		expect(refused.message).toContain("ACCESS_AUD");
		expect(refused.message).not.toContain("ACCESS_ISSUER");
	});

	it("lets everything through as the bridge, unchecked, with only the local-dev flag", async () => {
		expect(await authorize(request(), { OTTO_LOCAL_DEV: "true" }, keys)).toEqual({
			ok: true,
			caller: { role: "bridge", expiresAt: null },
		});
		expect(await authorize(request(), { OTTO_LOCAL_DEV: "1" }, keys)).toMatchObject({ ok: false });
	});

	it("checks the JWT when Access is configured, even with the local-dev flag", async () => {
		expect(await authorize(request(), { ...env, OTTO_LOCAL_DEV: "true" }, keys)).toMatchObject({ status: 401 });
	});
});

describe("handing the caller to the object", () => {
	it("carries the verified caller, replacing one the client sent", () => {
		const forged = request(undefined, { [CALLER_HEADER]: JSON.stringify({ role: "owner", expiresAt: null }) });
		const caller = { role: "bridge", expiresAt: 1_900_000_000_000 } as const;
		expect(callerFrom(withCaller(forged, caller))).toEqual(caller);
	});

	it("finds no caller on a request the Worker didn't mark", () => {
		expect(callerFrom(request())).toBeUndefined();
		expect(callerFrom(request(undefined, { [CALLER_HEADER]: "{not json" }))).toBeUndefined();
		expect(callerFrom(request(undefined, { [CALLER_HEADER]: '{"role":"admin","expiresAt":1}' }))).toBeUndefined();
	});
});
