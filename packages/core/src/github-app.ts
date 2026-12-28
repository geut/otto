// Otto as a GitHub App (see the ticket's ADR): the owner's four settings, checked, and the installation tokens Otto
// mints with them. Each token is asked for only the approved repositories and a fixed permission set, which GitHub then
// enforces on it, whatever the App itself allows. Tokens live in memory only. One is replaced at the next read once it
// nears its expiry, or once GitHub rejects it: no timer runs between reads.
//
// The requests themselves go through the GitHub client (`github.ts`), so its origin, redirect and timeout guards cover
// the token exchange too.
import { compile, obj, str } from "@earendil-works/pi-schema";
import githubAppJwt from "universal-github-app-jwt";
import type { GitHubFailure, GitHubResult } from "./github.ts";

/** What every installation token is asked for: nothing more, whatever the App is given. */
export const APP_PERMISSIONS = {
	metadata: "read",
	issues: "write",
	pull_requests: "read",
	checks: "read",
} as const;
/** A token with no more than this left is replaced before a request. GitHub's last an hour. */
export const APP_RENEWAL_MARGIN_MS = 5 * 60 * 1000;

/** The owner's settings as the host reads them. An unset or blank one is missing. */
export type GitHubAppSettings = {
	/** `OTTO_GITHUB_APP_ID`. */
	readonly appId?: string | undefined;
	/** `OTTO_GITHUB_APP_INSTALLATION_ID`. */
	readonly installationId?: string | undefined;
	/** `OTTO_GITHUB_APP_PRIVATE_KEY`: the PEM file the App's page downloads (PKCS#1), or a PKCS#8 one. */
	readonly privateKey?: string | undefined;
	/** `OTTO_GITHUB_REPOS`: the approved repositories, `owner/repo` separated by commas, all of one owner. */
	readonly repos?: string | undefined;
};

/** The settings, checked. */
export type GitHubApp = {
	readonly appId: string;
	readonly installationId: string;
	/** A PKCS#8 PEM. */
	readonly privateKey: string;
	/** At least one, each `owner/repo`, all of one owner. */
	readonly repos: readonly string[];
};

type Failed = { readonly ok: false; readonly failure: GitHubFailure };
const misconfigured = (reason: string): Failed => ({ ok: false, failure: { kind: "app_misconfigured", reason } });

const NAMES = {
	appId: "OTTO_GITHUB_APP_ID",
	installationId: "OTTO_GITHUB_APP_INSTALLATION_ID",
	privateKey: "OTTO_GITHUB_APP_PRIVATE_KEY",
	repos: "OTTO_GITHUB_REPOS",
} as const satisfies Record<keyof GitHubAppSettings, string>;

const ID = /^[1-9][0-9]{0,15}$/;
/** A GitHub owner or repository name: its name characters, but never `.` or `..`, which would leave a route. */
export const isGitHubName = (name: string) => /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== "." && name !== "..";

export const BAD_REPOS = `${NAMES.repos} isn't a comma-separated list of owner/repo names`;

/** The repositories a list of `owner/repo` separated by commas names, each once; undefined when it isn't such a list. */
export function parseRepos(list: string): readonly string[] | undefined {
	const repos = [...new Set(list.split(",").map((repo) => repo.trim()))].filter((repo) => repo !== "");
	const names = repos.map((repo) => repo.split("/"));
	return names.length > 0 && names.every((parts) => parts.length === 2 && parts.every(isGitHubName))
		? repos
		: undefined;
}

/**
 * The App the settings give, why they give none, or undefined when none but the approved repositories is set (Otto isn't
 * a GitHub App then: its token's searches are limited to them). A reason names a setting, never its value.
 */
export function parseGitHubApp(settings: GitHubAppSettings): GitHubResult<GitHubApp> | undefined {
	const appId = settings.appId?.trim() ?? "";
	const installationId = settings.installationId?.trim() ?? "";
	const pem = settings.privateKey?.trim() ?? "";
	const list = settings.repos?.trim() ?? "";
	const missing = [
		...(appId === "" ? [NAMES.appId] : []),
		...(installationId === "" ? [NAMES.installationId] : []),
		...(pem === "" ? [NAMES.privateKey] : []),
		...(list === "" ? [NAMES.repos] : []),
	];
	if (appId === "" && installationId === "" && pem === "") return undefined;
	if (missing.length > 0)
		return misconfigured(`${missing.join(" and ")} ${missing.length === 1 ? "isn't" : "aren't"} set`);
	if (!ID.test(appId)) return misconfigured(`${NAMES.appId} isn't a positive integer`);
	if (!ID.test(installationId)) return misconfigured(`${NAMES.installationId} isn't a positive integer`);
	const privateKey = pkcs8Pem(pem);
	if (privateKey === undefined) return misconfigured(BAD_KEY);
	const repos = parseRepos(list);
	if (repos === undefined) return misconfigured(BAD_REPOS);
	if (new Set(repos.map((repo) => repo.split("/")[0]?.toLowerCase())).size > 1) {
		return misconfigured(`${NAMES.repos} names repositories of more than one owner, and an installation is for one`);
	}
	return { ok: true, data: { appId, installationId, privateKey, repos } };
}

/** The one of `repos` that `name` (`owner/repo`) is. GitHub's names ignore case. */
export const findRepo = (repos: readonly string[], name: string) =>
	repos.find((repo) => repo.toLowerCase() === name.toLowerCase());

const BAD_KEY = `${NAMES.privateKey} isn't an RSA private key in PEM form (the .pem file the App's page downloads)`;
const PEM = /-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END (?:RSA )?PRIVATE KEY-----/;

/**
 * The key as a PKCS#8 PEM, or undefined when `text` holds no private key. WebCrypto, which signs the JWT, imports only
 * PKCS#8, and GitHub's keys are PKCS#1: such a key is put in the PKCS#8 envelope, which only names its algorithm. Line
 * breaks may be written as `\n`, as in a one-line env value.
 */
function pkcs8Pem(text: string): string | undefined {
	const [, pkcs1, base64 = ""] = PEM.exec(text.replace(/\\n/g, "\n")) ?? [];
	let der: number[];
	try {
		der = [...atob(base64)].map((char) => char.charCodeAt(0));
	} catch {
		return undefined;
	}
	if (der.length === 0) return undefined;
	if (pkcs1 !== undefined) {
		// PrivateKeyInfo { version 0, algorithm rsaEncryption with NULL parameters, privateKey as an OCTET STRING }.
		const version = [0x02, 0x01, 0x00];
		const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
		der = derField(0x30, [...version, ...rsaEncryption, ...derField(0x04, der)]);
	}
	const body = btoa(der.map((byte) => String.fromCharCode(byte)).join(""));
	return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
}

/** One DER field: its tag, its length, and its content. */
function derField(tag: number, content: readonly number[]): number[] {
	const length: number[] = [];
	for (let n = content.length; n > 0; n = Math.floor(n / 256)) length.unshift(n % 256);
	return [tag, ...(content.length < 0x80 ? [content.length] : [0x80 + length.length, ...length]), ...content];
}

/** A run of the key this long is scrubbed. A shorter one can't be told from other text. */
const KEY_RUN = 16;

/** The base64 of the key without its line breaks, in each form it may show in. */
function keyForms(privateKey: string | undefined): readonly string[] {
	const body = (privateKey ?? "").replace(/-----[^-]*-----|\\[nrt]/g, "").replace(/[^A-Za-z0-9+/]/g, "");
	const forms = [body];
	try {
		// One form holds the other's bytes further in, where base64 may group them in threes from another byte.
		const der = atob(body);
		for (const shift of [1, 2]) forms.push(btoa(der.slice(shift)).replace(/=/g, ""));
	} catch {
		// Not base64, so not a key: only what was set is scrubbed.
	}
	return forms;
}

/** The base64 characters in `text`, with where each is: not those of an escaped line break. */
const base64In = (text: string) => [...text.matchAll(/\\[nrt]|[A-Za-z0-9+/]/g)].filter(([char]) => char.length === 1);

/**
 * Where the end of a text still being written may be the start of a run of the key, too short yet to be scrubbed; the
 * text's length when it isn't. Fewer than `least` characters aren't taken for one.
 */
export function keyTail(privateKey: string | undefined, least: number): (text: string) => number {
	const forms = keyForms(privateKey);
	return (text) => {
		const from = Math.max(0, text.length - 200);
		const chars = base64In(text.slice(from));
		for (let n = Math.min(KEY_RUN - 1, chars.length); n >= least; n--) {
			const run = chars.slice(-n);
			const compact = run.map(([char]) => char).join("");
			if (forms.some((form) => form.includes(compact))) return from + (run[0]?.index ?? 0);
		}
		return text.length;
	};
}

/**
 * A scrub of the key from a text, however the text wraps it: it compares base64 characters alone, skipping line breaks
 * (written as `\n` too), spaces and quoting. It knows the key in its PKCS#1 and PKCS#8 forms, whichever was set.
 */
export function keyScrubber(privateKey: string | undefined): (text: string) => string {
	const runs = new Set<string>();
	for (const form of keyForms(privateKey)) {
		for (let at = 0; at + KEY_RUN <= form.length; at++) runs.add(form.slice(at, at + KEY_RUN));
	}
	return (text) => {
		if (runs.size === 0 || text.length < KEY_RUN) return text;
		const chars = base64In(text);
		const compact = chars.map(([char]) => char).join("");
		let scrubbed = "";
		/** Where in `text` the part not yet copied starts. */
		let rest = 0;
		for (let at = 0; at + KEY_RUN <= compact.length; at++) {
			if (!runs.has(compact.slice(at, at + KEY_RUN))) continue;
			const start = chars[at]?.index ?? 0;
			while (runs.has(compact.slice(at + 1, at + 1 + KEY_RUN))) at++;
			at += KEY_RUN - 1;
			scrubbed += `${text.slice(rest, start)}[redacted]`;
			rest = (chars[at]?.index ?? 0) + 1;
		}
		return scrubbed + text.slice(rest);
	};
}

const installationShape = compile(obj({ account: obj({ login: str() }, { open: true }) }, { open: true }));
const tokenShape = compile(obj({ token: str(), expires_at: str() }, { open: true }));

export type InstallationTokens = {
	/** The token to use now: the one held, or a new one when there is none or it nears its expiry. */
	current(): Promise<GitHubResult<string>>;
	/** GitHub rejected this token: the next `current` mints another, unless one replaced it already. */
	drop(token: string): void;
	/** The tokens and JWTs made that haven't expired, those replaced too: GitHub may still echo one. */
	secrets(): readonly string[];
};

/** The App's installation tokens. `exchange` sends a request with the JWT as its bearer: a POST of `body`, else a GET. */
export function installationTokens(
	app: GitHubApp,
	now: () => number,
	exchange: (path: string, jwt: string, body?: unknown) => Promise<GitHubResult<unknown>>,
): InstallationTokens {
	let held: { readonly token: string; readonly expiresAt: number } | undefined;
	/** The mint under way, which concurrent reads share. */
	let minting: Promise<GitHubResult<string>> | undefined;
	/** Every token and JWT made, with its expiry. */
	const made = new Map<string, number>();

	async function mint(): Promise<GitHubResult<string>> {
		for (const [secret, expiresAt] of made) if (expiresAt <= now()) made.delete(secret);
		let jwt: string;
		try {
			// The library backdates `iat` by 30 s, for clocks that differ: 30 s more makes it GitHub's advised 60. It sets
			// `exp` 10 minutes after `iat`, GitHub's longest.
			const signed = await githubAppJwt({
				id: app.appId,
				privateKey: app.privateKey,
				now: Math.floor(now() / 1000) - 30,
			});
			jwt = signed.token;
			made.set(jwt, signed.expiration * 1000);
		} catch {
			return misconfigured(BAD_KEY);
		}
		// The token request names repositories without their owner, so another owner's installation could grant one of the
		// same name: no token is asked for until the installation is known to be the approved owner's.
		const route = `/app/installations/${app.installationId}`;
		const installation = await exchange(route, jwt);
		if (!installation.ok) return { ok: false, failure: mintFailure(installation.failure) };
		if (!installationShape.check(installation.data)) return { ok: false, failure: { kind: "unexpected_shape" } };
		const owner = app.repos[0]?.split("/")[0] ?? "";
		if (installation.data.account.login.toLowerCase() !== owner.toLowerCase()) {
			return { ok: false, failure: { kind: "app_wrong_owner" } };
		}
		const answer = await exchange(`${route}/access_tokens`, jwt, {
			repositories: app.repos.map((repo) => repo.slice(repo.indexOf("/") + 1)),
			permissions: APP_PERMISSIONS,
		});
		if (!answer.ok) return { ok: false, failure: mintFailure(answer.failure) };
		const expiresAt = tokenShape.check(answer.data) ? Date.parse(answer.data.expires_at) : Number.NaN;
		if (!tokenShape.check(answer.data) || answer.data.token === "" || Number.isNaN(expiresAt)) {
			return { ok: false, failure: { kind: "unexpected_shape" } };
		}
		const { token } = answer.data;
		made.set(token, expiresAt);
		held = { token, expiresAt };
		return { ok: true, data: token };
	}

	return {
		async current() {
			if (held !== undefined && held.expiresAt - now() > APP_RENEWAL_MARGIN_MS) return { ok: true, data: held.token };
			minting ??= mint().finally(() => {
				minting = undefined;
			});
			return minting;
		},
		drop(token) {
			if (held?.token === token) held = undefined;
		},
		secrets: () => [...made.keys()],
	};
}

/** What a failed token request says of the App. Any other failure says the same as for a read. */
function mintFailure(failure: GitHubFailure): GitHubFailure {
	if (failure.kind === "unauthorized") return { kind: "app_rejected" };
	if (failure.kind === "not_found") return { kind: "app_not_installed" };
	if (failure.kind === "forbidden") return { kind: "app_suspended" };
	if (failure.kind === "github_error" && failure.status === 422) return { kind: "app_not_granted" };
	return failure;
}
