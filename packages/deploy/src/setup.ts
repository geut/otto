// Setup: puts the owner's Otto on their hostname behind Cloudflare Access. In order, and stopping at the first
// failure: read the Zero Trust org, make the bridge's service token, make the Access app for the hostname, and only
// then deploy the Worker to that hostname alone. What it made is kept in a state file, so running it again reuses it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	fchmodSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Credentials, credentialsPath } from "../../factory-bridge/src/config.ts";
import type {
	AccessApp,
	AccessAppBody,
	Cloudflare,
	IdentityProvider,
	NewServiceToken,
	Policy,
	ServiceToken,
} from "./cloudflare.ts";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
/** The Worker's deploy config: no workers.dev or preview URL. */
export const WRANGLER_CONFIG = join(root, "packages/host-cloudflare/wrangler.jsonc");
export const WRANGLER_BIN = join(root, "node_modules/wrangler/bin/wrangler.js");

/** Under the Otto home, next to the bridge's credentials: what teardown needs. IDs only, never a secret. */
export const STATE_FILE = "cloudflare.json";
export const statePath = (home: string) => join(home, STATE_FILE);

/** How long an Access login lasts, so how long a revoked token's open socket can stay open (ADR-0001). */
export const SESSION_DURATION = "24h";
/**
 * Setup's names for what it makes: the hostname and a random tag new for each create. Setup records the name before it
 * asks Cloudflare to create, so a run whose answer was lost finds what it made by that name, and never takes anything
 * it didn't make (nothing else has the tag).
 */
/** The var that marks a Worker as this setup's deploy (`State.worker.deployId`). */
export const DEPLOY_ID_VAR = "OTTO_DEPLOY_ID";
export const tokenName = (hostname: string, tag = newTag()) => `otto-bridge ${hostname} ${tag}`;
export const appName = (hostname: string, tag = newTag()) => `otto ${hostname} ${tag}`;
const newTag = () => randomBytes(4).toString("hex");
const newDeployId = () => randomBytes(16).toString("hex");
/** The logins setup offers the owner when the org has them, by Access identity-provider type. */
const LOGINS: Record<string, string> = { github: "GitHub", onetimepin: "one-time PIN" };

export type State = {
	accountId: string;
	hostname: string;
	ownerEmail?: string;
	teamDomain?: string;
	serviceToken?: { id: string; clientId: string; name: string };
	app?: { id: string; aud: string; name: string };
	/** Creates asked of Cloudflare whose answer isn't recorded yet, by the name each was made with. */
	pending?: { serviceToken?: string; app?: string };
	/**
	 * The Worker setup deploys, recorded before it runs `wrangler deploy`. `deployId` is new for this setup and goes on
	 * the Worker as its `OTTO_DEPLOY_ID` var: the evidence that a Worker of this name is setup's, which teardown checks
	 * before deleting it (a name alone can be taken by someone else's Worker after a deploy that failed). `deployedAt`
	 * once the deploy finished; `deleted` once teardown removed the Worker but not yet its custom domain (`domainIds`).
	 */
	worker?: {
		name: string;
		deployId: string;
		deployedAt?: string;
		deleted?: boolean;
		/** The custom-domain records that served setup's Worker, tracked by ID rather than Worker name. */
		domainIds?: string[];
	};
};

export type SetupOptions = {
	hostname: string;
	ownerEmail: string;
	accountId: string;
	/** The bridge's home (`OTTO_HOME`): its credentials file and setup's state file go there. */
	home: string;
	cloudflare: Cloudflare;
	/** Runs `wrangler` with these arguments; resolves when it exits 0, rejects otherwise. */
	wrangler: (args: string[]) => Promise<void>;
	log: (line: string) => void;
};

export class SetupError extends Error {}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** A bare hostname from what the owner typed (a URL's scheme and path dropped), or `undefined` if it isn't one. */
export function parseHostname(input: string): string | undefined {
	const host = input
		.trim()
		.replace(/^[a-z]+:\/\//i, "")
		.replace(/[/?#].*$/, "")
		.toLowerCase();
	return HOSTNAME.test(host) ? host : undefined;
}

export const isEmail = (input: string) => EMAIL.test(input.trim());

/** The org's GitHub and one-time-PIN logins, as the app's `allowed_idps`, and their names for the owner. */
export function pickLogins(providers: readonly IdentityProvider[]): { ids: string[]; names: string[] } {
	const picked = providers.filter((provider) => provider.type in LOGINS);
	return { ids: picked.map((p) => p.id), names: [...new Set(picked.map((p) => LOGINS[p.type] as string))] };
}

/** The Access app: exactly the hostname; the bridge by its service token (Service Auth), the owner by email. */
/** The app: exactly the hostname, its logins only those given (never Access's default of every login the org has). */
export function appBody({
	name,
	hostname,
	ownerEmail,
	serviceTokenId,
	loginIds,
}: {
	name: string;
	hostname: string;
	ownerEmail: string;
	serviceTokenId: string;
	loginIds: readonly string[];
}): AccessAppBody {
	return {
		name,
		type: "self_hosted",
		domain: hostname,
		session_duration: SESSION_DURATION,
		app_launcher_visible: false,
		allowed_idps: [...loginIds],
		policies: [
			// Service Auth (non_identity): the only kind that admits a service token under strict service-token mode.
			{ name: "otto bridge", decision: "non_identity", include: [{ service_token: { token_id: serviceTokenId } }] },
			{ name: "otto owner", decision: "allow", include: [{ email: { email: ownerEmail } }] },
		],
	};
}

const same = (policy: Policy | undefined, wanted: Policy) =>
	policy !== undefined &&
	policy.decision === wanted.decision &&
	JSON.stringify(policy.include) === JSON.stringify(wanted.include);

/** Whether an existing app already is what setup would make, so it needs no update. */
export function appMatches(app: AccessApp, wanted: AccessAppBody): boolean {
	const policies = app.policies ?? [];
	const sorted = (ids: readonly string[] | undefined) => JSON.stringify([...(ids ?? [])].sort());
	return (
		app.type === wanted.type &&
		app.domain === wanted.domain &&
		app.session_duration === wanted.session_duration &&
		sorted(app.allowed_idps) === sorted(wanted.allowed_idps) &&
		policies.length === wanted.policies.length &&
		wanted.policies.every((policy) => policies.some((have) => same(have, policy)))
	);
}

/** `wrangler deploy` to the hostname alone, with Access's issuer and audience, the owner and the bridge as vars. */
export function deployArgs({
	hostname,
	issuer,
	audience,
	ownerEmail,
	bridgeClientId,
	deployId,
	config = WRANGLER_CONFIG,
}: {
	hostname: string;
	issuer: string;
	audience: string;
	ownerEmail: string;
	bridgeClientId: string;
	deployId: string;
	config?: string;
}): string[] {
	const vars = {
		ACCESS_ISSUER: issuer,
		ACCESS_AUD: audience,
		OTTO_OWNER_EMAIL: ownerEmail,
		OTTO_BRIDGE_CLIENT_ID: bridgeClientId,
		[DEPLOY_ID_VAR]: deployId,
	};
	return [
		"deploy",
		"--config",
		config,
		"--domain",
		hostname,
		...Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`]),
	];
}

/** The deploy config must keep workers.dev and preview URLs off: either would serve Otto without Access. */
export function checkDeployConfig(path = WRANGLER_CONFIG): { name: string } {
	const config = JSON.parse(readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
	if (config.workers_dev !== false || config.preview_urls !== false) {
		throw new SetupError(
			`${path} must set "workers_dev": false and "preview_urls": false, or Otto would be reachable without Access`,
		);
	}
	return { name: String(config.name) };
}

export function readState(home: string): State | undefined {
	try {
		return JSON.parse(readFileSync(statePath(home), "utf8")) as State;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new SetupError(`${statePath(home)} can't be read: ${error instanceof Error ? error.message : error}`);
	}
}

/**
 * Written whole, owner-only, then moved into place: never half a file, never readable by others. The staging file is
 * new, with a random name, made exclusively (`wx`: never an existing file or a symlink's target) and owner-only before
 * a byte goes in; it is removed if anything fails.
 */
export function writePrivate(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			fchmodSync(fd, 0o600);
			writeSync(fd, `${JSON.stringify(value, null, "\t")}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}

const writeState = (home: string, state: State) => writePrivate(statePath(home), state);

function readCredentialsFile(home: string): Credentials {
	try {
		return JSON.parse(readFileSync(credentialsPath(home), "utf8")) as Credentials;
	} catch {
		return {};
	}
}

/** The bridge's credentials file, in 03's format: Otto's URL and the service token. The only place its secret goes. */
function writeCredentials(home: string, hostname: string, token: { clientId: string; secret: string }) {
	const credentials: Credentials = {
		url: `wss://${hostname}/bridge`,
		accessClientId: token.clientId,
		accessClientSecret: token.secret,
	};
	writePrivate(credentialsPath(home), credentials);
}

/** Runs setup. Returns the state it leaves; throws (a `SetupError` or a `CloudflareError`) before deploying on failure. */
export async function setup(options: SetupOptions): Promise<State> {
	const { hostname, ownerEmail, accountId, home, cloudflare, log } = options;
	const worker = checkDeployConfig();

	const previous = readState(home);
	if (previous && (previous.accountId !== accountId || previous.hostname !== hostname)) {
		throw new SetupError(
			`${statePath(home)} is for ${previous.hostname} on account ${previous.accountId}. Run teardown for it first, or use another OTTO_HOME.`,
		);
	}
	const state: State = previous ?? { accountId, hostname };
	state.ownerEmail = ownerEmail;

	// Before anything is made on Cloudflare: the state file can be written, so whatever is made can be recorded.
	writeState(home, state);

	// 1. The Zero Trust org: its team domain is the Access issuer.
	let org: Awaited<ReturnType<Cloudflare["organization"]>>;
	try {
		org = await cloudflare.organization();
	} catch (error) {
		throw new SetupError(
			`Can't read the Zero Trust organization of account ${accountId}. Set up Zero Trust first (https://one.dash.cloudflare.com, pick a team name), and check the API token can edit Access.\n  ${error instanceof Error ? error.message : error}`,
		);
	}
	if (!org?.auth_domain) {
		throw new SetupError(
			`Account ${accountId} has no Zero Trust team domain. Set up Zero Trust first (https://one.dash.cloudflare.com), then run setup again.`,
		);
	}
	state.teamDomain = org.auth_domain;
	const strict = org.strict_service_token_auth === true;
	log(`Zero Trust team: ${org.auth_domain}`);
	log(
		`Strict service-token mode: ${strict ? "on" : "off"}. The bridge gets in by a Service Auth policy, which works ${strict ? "under it" : "with it on or off"}.`,
	);

	// The owner's logins: GitHub and the one-time PIN, and no other. With neither, Access would offer no way in (or,
	// with the app's logins left unset, every login the org has): stop before making anything.
	const logins = pickLogins(await cloudflare.identityProviders());
	if (logins.ids.length === 0) {
		throw new SetupError(
			"Your Zero Trust org has no GitHub or one-time-PIN login, so Access would offer you no way in. Add the one-time PIN (Zero Trust → Settings → Authentication → Add new → One-time PIN), then run setup again.",
		);
	}

	// 2. The bridge's service token. Its secret is shown once, so it goes straight to the credentials file.
	const saved = readCredentialsFile(home);
	let token: { id: string; clientId: string; secret: string } | undefined;
	let existing: ServiceToken | undefined;
	if (state.serviceToken) {
		existing = await cloudflare.serviceToken(state.serviceToken.id);
		if (!existing) {
			log(`The service token ${state.serviceToken.name} is gone from Cloudflare: making a new one.`);
			state.serviceToken = undefined;
		}
	}
	if (!existing && state.pending?.serviceToken) {
		// An earlier run asked for this token and stopped before recording it: Cloudflare may have made it.
		const name = state.pending.serviceToken;
		existing = await findOne(await cloudflare.serviceTokens(name), `service tokens named ${name}`);
		if (existing) log(`Found the service token ${name} an earlier run made.`);
	}
	if (existing) {
		const secret = saved.accessClientId === existing.client_id ? saved.accessClientSecret : undefined;
		if (secret) {
			log(`Reusing the service token ${existing.name ?? existing.id} (${existing.client_id}).`);
			token = { id: existing.id, clientId: existing.client_id, secret };
		} else {
			// Setup's own token (recorded, or found by the name only it uses): a new secret breaks no one else.
			log(`The service token ${existing.name ?? existing.id}'s secret isn't in ${credentialsPath(home)}: rotating it.`);
			const rotated = await cloudflare.rotateServiceToken(existing.id);
			token = { id: existing.id, clientId: rotated.client_id ?? existing.client_id, secret: rotated.client_secret };
		}
	} else {
		const name = state.pending?.serviceToken ?? tokenName(hostname);
		state.pending = { ...state.pending, serviceToken: name };
		writeState(home, state);
		const created: NewServiceToken = await cloudflare.createServiceToken(name);
		token = { id: created.id, clientId: created.client_id, secret: created.client_secret };
		log(`Created the service token ${name} (${created.client_id}), valid for a year.`);
	}
	state.serviceToken = {
		id: token.id,
		clientId: token.clientId,
		name: existing?.name ?? state.serviceToken?.name ?? (state.pending?.serviceToken as string),
	};
	if (state.pending) delete state.pending.serviceToken;
	writeState(home, state);
	writeCredentials(home, hostname, token);

	// 3. The Access app, before anything is deployed: the hostname is never reachable without it.
	let found: AccessApp | undefined;
	if (state.app) {
		found = await cloudflare.app(state.app.id);
		if (!found) {
			log(`The Access app ${state.app.name} is gone from Cloudflare: making a new one.`);
			state.app = undefined;
		}
	}
	if (!found) {
		const onHost = (await cloudflare.apps(hostname)).filter((a) => a.domain === hostname);
		const pending = state.pending?.app;
		if (pending) {
			// As for the token: an app an earlier run asked for, by the name only it uses.
			found = await findOne(
				onHost.filter((a) => a.name === pending),
				`Access apps named ${pending}`,
			);
			if (found) log(`Found the Access app ${pending} an earlier run made.`);
		}
		const others = onHost.filter((a) => a.id !== found?.id);
		if (others.length > 0) {
			throw new SetupError(
				`An Access app setup didn't make already covers ${hostname} (${others.map((a) => a.name ?? a.id).join(", ")}). Remove it, or pick another hostname.`,
			);
		}
	}
	const name = found?.name ?? state.pending?.app ?? appName(hostname);
	const wanted = appBody({ name, hostname, ownerEmail, serviceTokenId: token.id, loginIds: logins.ids });
	let app: AccessApp;
	if (found && appMatches(found, wanted)) {
		log(`Reusing the Access app ${name} for ${hostname}.`);
		app = found;
	} else if (found) {
		app = await cloudflare.updateApp(found.id, wanted);
		log(`Updated the Access app ${name} for ${hostname}.`);
	} else {
		state.pending = { ...state.pending, app: name };
		writeState(home, state);
		app = await cloudflare.createApp(wanted);
		log(`Created the Access app ${name} for ${hostname}.`);
	}
	if (!app.id || !app.aud) throw new SetupError("Cloudflare made the Access app but returned no id or audience");
	state.app = { id: app.id, aud: app.aud, name };
	if (state.pending) delete state.pending.app;
	if (state.pending && Object.keys(state.pending).length === 0) delete state.pending;
	writeState(home, state);
	log(`  The bridge gets in with its service token (Service Auth); you get in as ${ownerEmail}.`);
	log(`  You log in with: ${logins.names.join(" or ")}.`);
	if (!logins.names.includes("GitHub")) log("  (No GitHub login in your org; add one in Zero Trust to offer it.)");

	// 4. Only now, the Worker: to the hostname alone, with Access's configuration.
	log(`Deploying ${worker.name} to https://${hostname} only (no workers.dev or preview URL)…`);
	const deployId = (state.worker?.name === worker.name && state.worker.deployId) || newDeployId();
	// Never deploy over a Worker setup didn't make: one of that name without this setup's deploy ID.
	const vars = await options.cloudflare.workerVars(worker.name);
	if (vars && vars[DEPLOY_ID_VAR] !== deployId) {
		throw new SetupError(
			`Account ${accountId} already has a Worker named ${worker.name} that setup didn't deploy. Remove it, or rename Otto's Worker ("name" in ${WRANGLER_CONFIG}), then run setup again.`,
		);
	}
	if (state.worker?.deployId !== deployId || state.worker.deleted) {
		state.worker = { name: worker.name, deployId };
		writeState(home, state);
	}
	await options.wrangler(
		deployArgs({
			hostname,
			issuer: `https://${org.auth_domain}`,
			audience: app.aud,
			ownerEmail,
			bridgeClientId: token.clientId,
			deployId,
		}),
	);
	// Save the domain identity while this deployment still owns the Worker name. Teardown may first run after
	// someone has deleted the original Worker and reused its name, when looking up ownership by name is too late.
	const domains = (await cloudflare.workerDomains(hostname)).filter(
		(domain) => domain.hostname === hostname && domain.service === worker.name,
	);
	if (domains.length !== 1 || (await cloudflare.workerVars(worker.name))?.[DEPLOY_ID_VAR] !== deployId) {
		throw new SetupError(`Could not verify the custom domain for ${hostname} after deploy. Run setup again.`);
	}
	state.worker = {
		name: worker.name,
		deployId,
		deployedAt: new Date().toISOString(),
		domainIds: domains.map((d) => d.id),
	};
	writeState(home, state);
	return state;
}

/** The one match, `undefined` for none; more than one is a mess setup won't guess its way through. */
async function findOne<T extends { id: string }>(matches: readonly T[], what: string): Promise<T | undefined> {
	if (matches.length > 1) {
		throw new SetupError(
			`There are ${matches.length} ${what} (${matches.map((m) => m.id).join(", ")}); delete all but one, then run setup again.`,
		);
	}
	return matches[0];
}

/** Runs wrangler as `node <bin> ...args`, its output shown, with the API token and account in its environment only. */
export function runWrangler({
	bin = WRANGLER_BIN,
	env,
}: {
	bin?: string;
	env: Record<string, string>;
}): (args: string[]) => Promise<void> {
	return (args) =>
		new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [bin, ...args], {
				cwd: root,
				stdio: ["ignore", "inherit", "inherit"],
				env: { ...process.env, ...env },
			});
			child.on("error", reject);
			child.on("exit", (code, signal) =>
				code === 0 ? resolve() : reject(new SetupError(`wrangler ${args[0]} failed (${signal ?? `exit ${code}`})`)),
			);
		});
}
