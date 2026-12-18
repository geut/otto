// Where `otto link` dials, and the Access service token it presents there. Setup saves both in the credentials file
// under the Otto home; environment variables override it.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { displayUrl } from "./redact.ts";

/** For local `wrangler dev`, which has no Access in front of it. */
export const DEFAULT_URL = "ws://localhost:8787/bridge";

/** The credentials file's name under the Otto home. It holds the token's secret: owner-only (0600). */
export const CREDENTIALS_FILE = "credentials.json";

/**
 * The credentials file's contents, all optional:
 * `{ "url": "wss://otto.example.com/bridge", "accessClientId": "….access", "accessClientSecret": "…" }`.
 */
export type Credentials = {
	readonly url?: string;
	readonly accessClientId?: string;
	readonly accessClientSecret?: string;
};

export type BridgeConfig = {
	readonly url: string;
	/** Sent on every WebSocket upgrade: the service token's, or none. */
	readonly headers: Record<string, string>;
	/** The token's client ID, which isn't secret, when one is configured. */
	readonly clientId: string | undefined;
};

export class ConfigError extends Error {}

export const credentialsPath = (home: string) => join(home, CREDENTIALS_FILE);

function readCredentials(path: string): Credentials {
	let mode: number;
	try {
		mode = statSync(path).mode;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	if (process.platform !== "win32" && (mode & 0o077) !== 0) {
		throw new ConfigError(
			`${path} can be read by others (mode ${(mode & 0o777).toString(8)}); it holds the bridge's Access secret. Run \`chmod 600 ${path}\`.`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new ConfigError(`${path} isn't valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ConfigError(`${path} must hold a JSON object`);
	}
	const credentials: Record<string, string> = {};
	for (const key of ["url", "accessClientId", "accessClientSecret"] as const) {
		const value = (parsed as Record<string, unknown>)[key];
		if (value === undefined || value === "") continue;
		if (typeof value !== "string") throw new ConfigError(`${path}: ${key} must be a string`);
		credentials[key] = value;
	}
	return credentials;
}

/** A token is an ID and its secret together; one without the other is a mistake worth stopping for. */
function pair(id: string | undefined, secret: string | undefined, names: [id: string, secret: string]) {
	if (id === undefined && secret === undefined) return undefined;
	if (id === undefined) throw new ConfigError(`${names[1]} is set but ${names[0]} is missing`);
	if (secret === undefined) throw new ConfigError(`${names[0]} is set but ${names[1]} is missing`);
	// Each half goes out as a header value: printable ASCII with no spaces, as Access issues them. Anything else would
	// fail in the WebSocket, whose error quotes the value; name the field instead, never its value.
	for (const [value, name] of [
		[id, names[0]],
		[secret, names[1]],
	] as const) {
		if (!/^[\x21-\x7e]+$/.test(value)) {
			throw new ConfigError(`${name} has characters a service token can't (spaces, line breaks, or non-ASCII)`);
		}
	}
	return { id, secret };
}

/**
 * This machine by address: 127.0.0.0/8 or ::1. Only a numeric address is taken, never a name such as `localhost`,
 * which resolution could send anywhere; so a token sent here never crosses a network.
 */
export function isLoopback(hostname: string): boolean {
	return hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** Node's WebSocket takes `http:` for `ws:` and `https:` for `wss:`. */
const WEBSOCKET_SCHEME: Record<string, "ws:" | "wss:"> = {
	"ws:": "ws:",
	"wss:": "wss:",
	"http:": "ws:",
	"https:": "wss:",
};

/**
 * The WebSocket scheme `url` dials, as the URL parser reads it (after it strips leading whitespace and folds case), or
 * `undefined` for a URL it can't parse or a scheme a WebSocket can't take. The transport rule and the link's choice of
 * a direct connection both read the scheme here, so they can't disagree.
 */
export function websocketScheme(url: string): "ws:" | "wss:" | undefined {
	const parsed = URL.parse(url);
	return parsed === null ? undefined : WEBSOCKET_SCHEME[parsed.protocol];
}

/**
 * A token goes only over TLS (`wss://` or `https://`), unless Otto is at this machine's loopback address. `secrets` is
 * the token's secret when one is configured, kept out of any message.
 */
function checkUrl(url: string, secrets: readonly string[]): void {
	const shown = displayUrl(url, secrets);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new ConfigError(`Otto's URL isn't a URL: ${shown}`);
	}
	const scheme = websocketScheme(url);
	if (scheme === undefined) {
		throw new ConfigError(`Otto's URL must start with wss:// (or ws:// for local development): ${shown}`);
	}
	if (secrets.length > 0 && scheme === "ws:" && !isLoopback(parsed.hostname)) {
		throw new ConfigError(
			`Otto's URL ${shown} isn't encrypted: the Access service token is sent only over wss://, or ws:// to 127.0.0.1 or [::1]`,
		);
	}
}

/**
 * The bridge's config: `OTTO_URL`, `OTTO_ACCESS_CLIENT_ID` and `OTTO_ACCESS_CLIENT_SECRET` over the credentials file
 * under `home`, over the local default. The token is taken whole from one place: when the environment names either
 * half, the file's token is ignored.
 */
export function resolveConfig(home: string, env: Record<string, string | undefined> = process.env): BridgeConfig {
	const path = credentialsPath(home);
	const file = readCredentials(path);
	const set = (value: string | undefined) => (value === undefined || value === "" ? undefined : value);
	const envId = set(env.OTTO_ACCESS_CLIENT_ID);
	const envSecret = set(env.OTTO_ACCESS_CLIENT_SECRET);
	const token =
		envId !== undefined || envSecret !== undefined
			? pair(envId, envSecret, ["OTTO_ACCESS_CLIENT_ID", "OTTO_ACCESS_CLIENT_SECRET"])
			: pair(file.accessClientId, file.accessClientSecret, [
					`accessClientId in ${path}`,
					`accessClientSecret in ${path}`,
				]);
	const url = set(env.OTTO_URL) ?? file.url ?? DEFAULT_URL;
	checkUrl(url, token ? [token.secret] : []);
	return {
		url,
		headers: token ? { "CF-Access-Client-Id": token.id, "CF-Access-Client-Secret": token.secret } : {},
		clientId: token?.id,
	};
}
