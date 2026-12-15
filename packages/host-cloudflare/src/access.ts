// Who may reach Otto: every request comes through the owner's Cloudflare Access app, which puts a JWT on it. The
// Worker verifies that JWT against the team's keys and tells the owner from the bridge. No Cloudflare imports, so
// it runs under Node's unit tests too.
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";

/** The header Access puts on every request it lets through. */
export const JWT_HEADER = "Cf-Access-Jwt-Assertion";
/** The header the Worker uses to tell the object who is calling. Set only by the Worker, after verifying. */
export const CALLER_HEADER = "X-Otto-Caller";

export type Role = "owner" | "bridge";

/** Who holds a socket, and when their Access login ends (ms since the epoch; `null` in local dev, unchecked). */
export type Caller = { readonly role: Role; readonly expiresAt: number | null };

export type AccessEnv = {
	/** The team's issuer, an origin such as `https://<team>.cloudflareaccess.com`. Keys at `<issuer>/cdn-cgi/access/certs`. */
	readonly ACCESS_ISSUER?: string;
	/** The Access app's audience tag (`aud`). */
	readonly ACCESS_AUD?: string;
	/** The owner's email; their login is the only person allowed. */
	readonly OTTO_OWNER_EMAIL?: string;
	/** The bridge's service-token client ID (the JWT's `common_name`). */
	readonly OTTO_BRIDGE_CLIENT_ID?: string;
	/** `"true"` lets requests through unchecked as the bridge when no Access variable is set. Local development only. */
	readonly OTTO_LOCAL_DEV?: string;
};

export type AccessConfig = {
	readonly issuer: string;
	readonly audience: string;
	readonly ownerEmail: string;
	readonly bridgeClientId: string;
};

const REQUIRED = ["ACCESS_ISSUER", "ACCESS_AUD", "OTTO_OWNER_EMAIL", "OTTO_BRIDGE_CLIENT_ID"] as const;

/**
 * Access's configuration from the Worker's vars. Fails closed: with any Access variable set, all are required; with
 * none set, only the local-dev flag lets requests through.
 */
export function accessConfig(env: AccessEnv): { config: AccessConfig } | { local: true } | { missing: string[] } {
	const missing = REQUIRED.filter((name) => !env[name]);
	if (missing.length === 0) {
		return {
			config: {
				issuer: (env.ACCESS_ISSUER as string).replace(/\/+$/, ""),
				audience: env.ACCESS_AUD as string,
				ownerEmail: env.OTTO_OWNER_EMAIL as string,
				bridgeClientId: env.OTTO_BRIDGE_CLIENT_ID as string,
			},
		};
	}
	if (missing.length === REQUIRED.length && env.OTTO_LOCAL_DEV === "true") return { local: true };
	return { missing };
}

const remoteKeys = new Map<string, JWTVerifyGetKey>();

/** The team's key set, fetched from Access and cached for the isolate's life (jose refreshes it on unknown keys). */
export function teamKeys(issuer: string): JWTVerifyGetKey {
	let keys = remoteKeys.get(issuer);
	if (!keys) {
		keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
		remoteKeys.set(issuer, keys);
	}
	return keys;
}

/** The JWT's claims if the team's keys signed it for this app and it hasn't expired; throws otherwise. */
export async function verifyAccessJwt(
	token: string,
	keys: JWTVerifyGetKey,
	{ issuer, audience }: Pick<AccessConfig, "issuer" | "audience">,
): Promise<JWTPayload> {
	const { payload } = await jwtVerify(token, keys, { issuer, audience, requiredClaims: ["exp"] });
	return payload;
}

/**
 * Who a verified JWT belongs to: the bridge (a service token whose `common_name` is the bridge's client ID), the owner
 * (a person whose `email` is the owner's, ignoring case), or nobody Otto knows (`undefined`).
 */
export function classify(
	payload: JWTPayload,
	{ ownerEmail, bridgeClientId }: Pick<AccessConfig, "ownerEmail" | "bridgeClientId">,
): Caller | undefined {
	const email = typeof payload.email === "string" ? payload.email : "";
	const commonName = typeof payload.common_name === "string" ? payload.common_name : "";
	const expiresAt = typeof payload.exp === "number" ? payload.exp * 1000 : null;
	if (expiresAt === null) return undefined;
	if (email && !commonName) {
		return email.toLowerCase() === ownerEmail.toLowerCase() ? { role: "owner", expiresAt } : undefined;
	}
	if (commonName && !email) return commonName === bridgeClientId ? { role: "bridge", expiresAt } : undefined;
	return undefined;
}

export type Authorization = { ok: true; caller: Caller } | { ok: false; status: 401 | 403 | 500; message: string };

/** Who is calling, or why they're refused. `keys` replaces the team's remote key set (tests). */
export async function authorize(request: Request, env: AccessEnv, keys?: JWTVerifyGetKey): Promise<Authorization> {
	const found = accessConfig(env);
	if ("local" in found) return { ok: true, caller: { role: "bridge", expiresAt: null } };
	if ("missing" in found) {
		return {
			ok: false,
			status: 500,
			message: `Access is not configured: missing ${found.missing.join(", ")}. Set them, or OTTO_LOCAL_DEV=true for local development only.`,
		};
	}
	const { config } = found;
	const token = request.headers.get(JWT_HEADER);
	if (!token)
		return { ok: false, status: 401, message: `no ${JWT_HEADER} header: this request did not come through Access` };
	let payload: JWTPayload;
	try {
		payload = await verifyAccessJwt(token, keys ?? teamKeys(config.issuer), config);
	} catch (error) {
		return {
			ok: false,
			status: 401,
			message: `the Access JWT did not verify: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const caller = classify(payload, config);
	if (!caller) return { ok: false, status: 403, message: "this Access login is neither Otto's owner nor its bridge" };
	return { ok: true, caller };
}

/** The request, carrying who is calling to the object. Replaces any caller header the client sent. */
export function withCaller(request: Request, caller: Caller): Request {
	const headers = new Headers(request.headers);
	headers.set(CALLER_HEADER, JSON.stringify(caller));
	return new Request(request, { headers });
}

/** The caller the Worker attached, or `undefined` if there is none (the object refuses such a request). */
export function callerFrom(request: Request): Caller | undefined {
	const raw = request.headers.get(CALLER_HEADER);
	if (!raw) return undefined;
	try {
		const value = JSON.parse(raw) as Partial<Caller>;
		const roleOk = value.role === "owner" || value.role === "bridge";
		const expiresOk = value.expiresAt === null || typeof value.expiresAt === "number";
		return roleOk && expiresOk ? { role: value.role as Role, expiresAt: value.expiresAt as number | null } : undefined;
	} catch {
		return undefined;
	}
}
