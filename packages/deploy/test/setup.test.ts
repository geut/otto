import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialsPath, resolveConfig } from "../../factory-bridge/src/config.ts";
import { Cloudflare, CloudflareError } from "../src/cloudflare.ts";
import {
	appBody,
	appMatches,
	checkDeployConfig,
	deployArgs,
	parseHostname,
	pickLogins,
	readState,
	SESSION_DURATION,
	SetupError,
	setup,
	statePath,
	writePrivate,
} from "../src/setup.ts";
import { startFakeCloudflare } from "./fake-cloudflare.ts";

const accountId = "acc123";
const apiToken = "cf-api-token-very-secret";
const hostname = "otto.example.com";
const ownerEmail = "owner@example.com";

describe("setup's requests", () => {
	it("takes a bare hostname from a URL, and refuses what isn't one", () => {
		expect(parseHostname("https://Otto.Example.com/bridge")).toBe("otto.example.com");
		expect(parseHostname("otto.example.com")).toBe("otto.example.com");
		expect(parseHostname("otto")).toBeUndefined();
		expect(parseHostname("otto example.com")).toBeUndefined();
	});

	it("offers the org's GitHub and one-time-PIN logins, and no others", () => {
		expect(
			pickLogins([
				{ id: "a", type: "google" },
				{ id: "b", type: "onetimepin" },
				{ id: "c", type: "github" },
			]),
		).toEqual({ ids: ["b", "c"], names: ["one-time PIN", "GitHub"] });
		expect(pickLogins([{ id: "a", type: "google" }])).toEqual({ ids: [], names: [] });
	});

	it("makes an app for exactly the hostname: the bridge by Service Auth, the owner by email", () => {
		expect(appBody({ name: "otto test", hostname, ownerEmail, serviceTokenId: "tok-1", loginIds: ["b", "c"] })).toEqual(
			{
				name: "otto test",
				type: "self_hosted",
				domain: hostname,
				session_duration: SESSION_DURATION,
				app_launcher_visible: false,
				allowed_idps: ["b", "c"],
				policies: [
					{ name: "otto bridge", decision: "non_identity", include: [{ service_token: { token_id: "tok-1" } }] },
					{ name: "otto owner", decision: "allow", include: [{ email: { email: ownerEmail } }] },
				],
			},
		);
		// Always the logins named: never left unset, which Access takes for every login the org has.
		expect(
			appBody({ name: "otto test", hostname, ownerEmail, serviceTokenId: "t", loginIds: [] }).allowed_idps,
		).toEqual([]);
	});

	it("tells an app that already is what it wants from one that isn't", () => {
		const wanted = appBody({ name: "otto test", hostname, ownerEmail, serviceTokenId: "tok-1", loginIds: ["b"] });
		const app = { id: "app", aud: "aud", ...wanted, policies: wanted.policies.map((p) => ({ ...p, id: "x" })) };
		expect(appMatches(app, wanted)).toBe(true);
		expect(appMatches({ ...app, domain: "other.example.com" }, wanted)).toBe(false);
		expect(
			appMatches(app, appBody({ name: "otto test", hostname, ownerEmail, serviceTokenId: "tok-2", loginIds: ["b"] })),
		).toBe(false);
		expect(
			appMatches(
				app,
				appBody({ name: "otto test", hostname, ownerEmail: "x@y.z", serviceTokenId: "tok-1", loginIds: ["b"] }),
			),
		).toBe(false);
	});

	it("deploys to the hostname alone, with Access's issuer, audience, the owner and the bridge as vars", () => {
		expect(
			deployArgs({
				hostname,
				issuer: "https://team.cloudflareaccess.com",
				audience: "aud-1",
				ownerEmail,
				bridgeClientId: "cid.access",
				deployId: "dep-1",
				config: "/c.jsonc",
			}),
		).toEqual([
			"deploy",
			"--config",
			"/c.jsonc",
			"--domain",
			hostname,
			"--var",
			"ACCESS_ISSUER:https://team.cloudflareaccess.com",
			"--var",
			"ACCESS_AUD:aud-1",
			"--var",
			`OTTO_OWNER_EMAIL:${ownerEmail}`,
			"--var",
			"OTTO_BRIDGE_CLIENT_ID:cid.access",
			"--var",
			"OTTO_DEPLOY_ID:dep-1",
		]);
	});

	it("deploys only a config with no workers.dev or preview URL", () => {
		expect(checkDeployConfig()).toEqual({ name: "otto" });
		const dir = mkdtempSync(join(tmpdir(), "otto-setup-"));
		const path = join(dir, "wrangler.jsonc");
		writeFileSync(path, '// a comment\n{ "name": "otto", "workers_dev": false }\n');
		expect(() => checkDeployConfig(path)).toThrow(/preview_urls/);
		rmSync(dir, { recursive: true });
	});
});

describe("writing a private file", () => {
	it("stages it owner-only from its first byte, in an open home, over a file others could read", () => {
		const dir = mkdtempSync(join(tmpdir(), "otto-private-"));
		chmodSync(dir, 0o755);
		const path = join(dir, "credentials.json");
		writeFileSync(path, "{}", { mode: 0o644 });
		const watch = watchModes(dir);
		writePrivate(path, { accessClientSecret: "s3cret" });
		watch.stop();
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ accessClientSecret: "s3cret" });
		expect(readdirSync(dir)).toEqual(["credentials.json"]);
		rmSync(dir, { recursive: true });
	});

	it("leaves no staging file behind when it can't put the file in place", () => {
		const dir = mkdtempSync(join(tmpdir(), "otto-private-"));
		const path = join(dir, "credentials.json");
		mkdirSync(path); // a directory in the way: the rename fails
		writeFileSync(join(path, "x"), "");
		expect(() => writePrivate(path, { accessClientSecret: "s3cret" })).toThrow();
		expect(readdirSync(dir)).toEqual(["credentials.json"]);
		rmSync(dir, { recursive: true });
	});

	it("never writes through a file already at a staging path", () => {
		// The staging path is new and random each time, and opened exclusively: a planted file or symlink isn't used.
		const dir = mkdtempSync(join(tmpdir(), "otto-private-"));
		const path = join(dir, "credentials.json");
		writePrivate(path, { a: 1 });
		writePrivate(path, { a: 2 });
		expect(readdirSync(dir)).toEqual(["credentials.json"]);
		rmSync(dir, { recursive: true });
	});
});

/** Records the mode of every file that appears in `dir` while watching: none must ever be readable by others. */
function watchModes(dir: string) {
	const seen: number[] = [];
	const watcher = watch(dir, (_event, name) => {
		try {
			if (name) seen.push(statSync(join(dir, name)).mode & 0o777);
		} catch {}
	});
	return {
		stop() {
			watcher.close();
			for (const mode of seen) expect(mode & 0o077).toBe(0);
		},
	};
}

describe("setup against a fake Cloudflare API", () => {
	let fake: Awaited<ReturnType<typeof startFakeCloudflare>>;
	let home: string;
	let deploys: string[][];
	let lines: string[];
	const run = (overrides: { wrangler?: (args: string[]) => Promise<void>; email?: string } = {}) =>
		setup({
			hostname,
			ownerEmail: overrides.email ?? ownerEmail,
			accountId,
			home,
			cloudflare: new Cloudflare({ apiToken, accountId, baseUrl: fake.baseUrl }),
			wrangler:
				overrides.wrangler ??
				(async (args) => {
					if (!fake.wrangler(args)) throw new Error(`wrangler ${args[0]} failed`);
					deploys.push(args);
				}),
			log: (line) => lines.push(line),
		});

	beforeEach(async () => {
		fake = await startFakeCloudflare({ accountId, apiToken });
		home = mkdtempSync(join(tmpdir(), "otto-setup-"));
		deploys = [];
		lines = [];
	});
	afterEach(async () => {
		await fake.close();
		rmSync(home, { recursive: true, force: true });
	});

	it("reads the org, makes the token, then the app, and only then deploys", async () => {
		const state = await run();
		expect(fake.trail()).toEqual([
			"GET /access/organizations",
			"GET /access/identity_providers",
			"POST /access/service_tokens",
			"GET /access/apps",
			"POST /access/apps",
			"GET /workers/scripts/otto/settings",
			"WRANGLER deploy",
			"GET /workers/domains",
			"GET /workers/scripts/otto/settings",
		]);
		expect(
			fake.calls.filter((c) => c.method !== "WRANGLER").every((c) => c.authorization === `Bearer ${apiToken}`),
		).toBe(true);
		expect(fake.calls[2]?.body).toEqual({
			name: expect.stringMatching(new RegExp(`^otto-bridge ${hostname} [0-9a-f]{8}$`)),
			duration: "8760h",
		});
		const [token] = [...fake.tokens.values()];
		const [app] = [...fake.apps.values()];
		expect(app?.name).toMatch(new RegExp(`^otto ${hostname} [0-9a-f]{8}$`));
		expect(fake.calls[4]?.body).toEqual(
			appBody({
				name: app?.name as string,
				hostname,
				ownerEmail,
				serviceTokenId: token?.id as string,
				loginIds: ["idp-github", "idp-pin"],
			}),
		);
		expect(deploys[0]).toEqual(
			deployArgs({
				hostname,
				issuer: "https://team.cloudflareaccess.com",
				audience: app?.aud as string,
				ownerEmail,
				bridgeClientId: token?.client_id as string,
				deployId: state.worker?.deployId as string,
			}),
		);
		expect(state.worker?.deployId).toMatch(/^[0-9a-f]{32}$/);
		expect(state).toMatchObject({
			accountId,
			hostname,
			serviceToken: { id: token?.id, clientId: token?.client_id },
			app: { id: app?.id, aud: app?.aud },
			worker: { name: "otto" },
		});
		expect(lines).toContain(
			"Strict service-token mode: on. The bridge gets in by a Service Auth policy, which works under it.",
		);
		expect(lines).toContain("  You log in with: GitHub or one-time PIN.");
	});

	it("leaves the bridge what `otto link` needs, and Access lets that token in", async () => {
		await run();
		const config = resolveConfig(home, {});
		expect(config.url).toBe(`wss://${hostname}/bridge`);
		const [token] = [...fake.tokens.values()];
		expect(config.headers).toEqual({
			"CF-Access-Client-Id": token?.client_id,
			"CF-Access-Client-Secret": token?.client_secret,
		});
		// Access in front of the hostname, under strict mode: the bridge's token gets through, a wrong one gets 401,
		// and no credentials get the login.
		expect(
			fake.admits(hostname, { clientId: token?.client_id as string, clientSecret: token?.client_secret as string }),
		).toBe(101);
		expect(fake.admits(hostname, { clientId: token?.client_id as string, clientSecret: "wrong" })).toBe(401);
		expect(fake.admits(hostname)).toBe(302);
	});

	it("writes the secret only to the 0600 credentials file, and the API token nowhere", async () => {
		await run();
		const [token] = [...fake.tokens.values()];
		expect(statSync(credentialsPath(home)).mode & 0o777).toBe(0o600);
		expect(statSync(statePath(home)).mode & 0o777).toBe(0o600);
		const state = readFileSync(statePath(home), "utf8");
		expect(state).not.toContain(token?.client_secret);
		expect(state).not.toContain(apiToken);
		expect(readFileSync(credentialsPath(home), "utf8")).not.toContain(apiToken);
		expect(lines.join("\n")).not.toContain(token?.client_secret);
	});

	it("reuses its token and app when run again, and makes no duplicates", async () => {
		const first = await run();
		const credentials = readFileSync(credentialsPath(home), "utf8");
		fake.calls.length = 0;
		const second = await run();
		expect(fake.trail()).toEqual([
			"GET /access/organizations",
			"GET /access/identity_providers",
			`GET /access/service_tokens/${first.serviceToken?.id}`,
			`GET /access/apps/${first.app?.id}`,
			"GET /workers/scripts/otto/settings",
			"WRANGLER deploy",
			"GET /workers/domains",
			"GET /workers/scripts/otto/settings",
		]);
		expect(fake.tokens.size).toBe(1);
		expect(fake.apps.size).toBe(1);
		expect(second.serviceToken).toEqual(first.serviceToken);
		expect(second.app).toEqual(first.app);
		expect(readFileSync(credentialsPath(home), "utf8")).toBe(credentials);
		expect(deploys[1]).toEqual(deploys[0]);
	});

	it("updates its app in place when the owner's email changes", async () => {
		const first = await run();
		fake.calls.length = 0;
		await run({ email: "new@example.com" });
		expect(fake.trail()).toContain(`PUT /access/apps/${first.app?.id}`);
		expect(fake.apps.size).toBe(1);
		expect(JSON.stringify([...fake.apps.values()][0]?.policies)).toContain("new@example.com");
	});

	it("rotates its token's secret when the credentials file lost it, rather than making another token", async () => {
		const first = await run();
		rmSync(credentialsPath(home));
		fake.calls.length = 0;
		await run();
		expect(fake.trail()).toContain(`POST /access/service_tokens/${first.serviceToken?.id}/rotate`);
		expect(fake.tokens.size).toBe(1);
		const [token] = [...fake.tokens.values()];
		expect(resolveConfig(home, {}).headers["CF-Access-Client-Secret"]).toBe(token?.client_secret);
	});

	it("never deploys when making the app fails, and finishes the job when run again", async () => {
		fake.failing.set("POST /access/apps", { status: 400, code: 12130, message: "access.api.error.invalid_request" });
		const failed = await run().catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(CloudflareError);
		expect(String(failed)).toContain("access.api.error.invalid_request");
		expect(fake.trail()).not.toContain("WRANGLER deploy");
		expect(deploys).toEqual([]);

		fake.failing.clear();
		await run();
		expect(fake.tokens.size).toBe(1);
		expect(fake.apps.size).toBe(1);
		expect(deploys).toHaveLength(1);
	});

	it("never deploys when making the token fails", async () => {
		fake.failing.set("POST /access/service_tokens", { status: 403, code: 10000, message: "Authentication error" });
		await expect(run()).rejects.toThrow(/Authentication error/);
		expect(fake.trail()).toEqual([
			"GET /access/organizations",
			"GET /access/identity_providers",
			"POST /access/service_tokens",
		]);
		expect(deploys).toEqual([]);
	});

	it("says Zero Trust isn't set up, and touches nothing else", async () => {
		fake.org = null;
		await expect(run()).rejects.toThrow(SetupError);
		await expect(run()).rejects.toThrow(/Set up Zero Trust first/);
		expect(fake.trail().every((call) => call === "GET /access/organizations")).toBe(true);
		expect(readState(home)).toEqual({ accountId, hostname, ownerEmail });
	});

	it("makes nothing when it can't save what it would make", async () => {
		chmodSync(home, 0o500);
		try {
			await expect(run()).rejects.toThrow(/EACCES/);
		} finally {
			chmodSync(home, 0o700);
		}
		expect(fake.calls).toEqual([]);
	});

	it("finds the token it made when its answer was lost, instead of making another", async () => {
		fake.failing.set("POST /access/service_tokens", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		expect(fake.tokens.size).toBe(1);
		expect(deploys).toEqual([]);
		fake.failing.clear();
		fake.calls.length = 0;
		const state = await run();
		// The secret was lost with the answer: the same token, its secret rotated.
		const [token] = [...fake.tokens.values()];
		expect(fake.tokens.size).toBe(1);
		expect(fake.trail()).toContain(`POST /access/service_tokens/${token?.id}/rotate`);
		expect(fake.trail()).not.toContain("POST /access/service_tokens");
		expect(state.serviceToken?.id).toBe(token?.id);
		expect(resolveConfig(home, {}).headers["CF-Access-Client-Secret"]).toBe(token?.client_secret);
	});

	it("finds the app it made when its answer was lost, instead of making another", async () => {
		fake.failing.set("POST /access/apps", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		expect(fake.apps.size).toBe(1);
		expect(deploys).toEqual([]);
		fake.failing.clear();
		fake.calls.length = 0;
		const state = await run();
		const [app] = [...fake.apps.values()];
		expect(fake.apps.size).toBe(1);
		expect(fake.trail()).not.toContain("POST /access/apps");
		expect(state.app).toMatchObject({ id: app?.id, aud: app?.aud });
		expect(deploys).toHaveLength(1);
	});

	/** Puts a thing on the account that setup didn't make, as `fake.calls` doesn't see. */
	const plantToken = (name: string) => {
		const token = {
			id: `planted-${name}`,
			client_id: `planted-${name}.access`,
			client_secret: "theirs",
			name,
			duration: "8760h",
		};
		fake.tokens.set(token.id, token);
		return token;
	};
	const plantApp = (name: string) => {
		const app = {
			id: `planted-app-${name}`,
			aud: "their-aud",
			name,
			type: "self_hosted",
			domain: hostname,
			session_duration: "1h",
			policies: [{ decision: "allow", include: [{ email: { email: "someone@else.com" } }] }],
		};
		fake.apps.set(app.id, app);
		return structuredClone(app);
	};

	it("finds a replacement token it made when that answer was lost too, instead of making a third", async () => {
		const first = await run();
		fake.tokens.delete(first.serviceToken?.id as string); // gone from Cloudflare
		fake.failing.set("POST /access/service_tokens", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		expect(fake.tokens.size).toBe(1);
		expect(readState(home)?.serviceToken).toBeUndefined();
		fake.failing.clear();
		fake.calls.length = 0;
		const state = await run();
		const [token] = [...fake.tokens.values()];
		expect(fake.tokens.size).toBe(1);
		expect(fake.trail()).not.toContain("POST /access/service_tokens");
		expect(fake.trail()).toContain(`POST /access/service_tokens/${token?.id}/rotate`);
		expect(state.serviceToken?.id).toBe(token?.id);
		expect(state.pending).toBeUndefined();
		expect(resolveConfig(home, {}).headers["CF-Access-Client-Secret"]).toBe(token?.client_secret);
	});

	it("finds a replacement app it made when that answer was lost too, instead of making a third", async () => {
		const first = await run();
		fake.apps.delete(first.app?.id as string);
		fake.failing.set("POST /access/apps", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		expect(fake.apps.size).toBe(1);
		expect(readState(home)?.app).toBeUndefined();
		fake.failing.clear();
		fake.calls.length = 0;
		const state = await run();
		const [app] = [...fake.apps.values()];
		expect(fake.apps.size).toBe(1);
		expect(fake.trail()).not.toContain("POST /access/apps");
		expect(state.app).toMatchObject({ id: app?.id, aud: app?.aud });
		expect(state.pending).toBeUndefined();
		expect(deploys).toHaveLength(2);
	});

	it("never takes over a token it didn't make, even one named as it names its own", async () => {
		const theirs = plantToken(`otto-bridge ${hostname}`);
		const alsoTheirs = plantToken(`otto-bridge ${hostname} 0123abcd`);
		const state = await run();
		expect(fake.trail().filter((c) => c.includes("/rotate"))).toEqual([]);
		expect(fake.tokens.get(theirs.id)?.client_secret).toBe("theirs");
		expect(fake.tokens.get(alsoTheirs.id)?.client_secret).toBe("theirs");
		expect(state.serviceToken?.id).not.toBe(theirs.id);
		expect(state.serviceToken?.id).not.toBe(alsoTheirs.id);
	});

	it("won't take over an Access app it didn't make for the hostname, even one named as it names its own", async () => {
		const theirs = plantApp(`otto ${hostname} 0123abcd`);
		await expect(run()).rejects.toThrow(/didn't make already covers/);
		expect(fake.trail().filter((c) => c.startsWith("PUT") || c === "POST /access/apps")).toEqual([]);
		expect(fake.apps.get(theirs.id)).toEqual(theirs);
		expect(deploys).toEqual([]);
	});

	it("stops on two tokens with the name of the one it asked for, and touches neither", async () => {
		fake.failing.set("POST /access/service_tokens", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		const [made] = [...fake.tokens.values()];
		plantToken(made?.name as string);
		fake.failing.clear();
		fake.calls.length = 0;
		await expect(run()).rejects.toThrow(/There are 2 service tokens named/);
		expect(fake.trail().filter((c) => c.startsWith("POST"))).toEqual([]);
		expect(deploys).toEqual([]);
	});

	it("stops on two apps with the name of the one it asked for, and touches neither", async () => {
		fake.failing.set("POST /access/apps", { status: 502, code: 0, message: "Bad gateway", after: true });
		await expect(run()).rejects.toThrow(/Bad gateway/);
		const [made] = [...fake.apps.values()];
		plantApp(made?.name as string);
		fake.failing.clear();
		fake.calls.length = 0;
		await expect(run()).rejects.toThrow(/There are 2 Access apps named/);
		expect(fake.trail().filter((c) => c.startsWith("POST /access/apps") || c.startsWith("PUT"))).toEqual([]);
		expect(deploys).toEqual([]);
	});

	it("stops before making anything when the org has neither GitHub nor one-time-PIN login", async () => {
		fake.identityProviders = [{ id: "idp-google", type: "google", name: "Google" }];
		await expect(run()).rejects.toThrow(/no GitHub or one-time-PIN login/);
		expect(fake.trail()).toEqual(["GET /access/organizations", "GET /access/identity_providers"]);
		expect(fake.tokens.size + fake.apps.size).toBe(0);
		expect(deploys).toEqual([]);
	});

	it("reports strict mode off, and says when the org has no GitHub login", async () => {
		fake.org = { auth_domain: "team.cloudflareaccess.com", strict_service_token_auth: false };
		fake.identityProviders = [{ id: "idp-pin", type: "onetimepin", name: "PIN" }];
		await run();
		expect(lines.some((l) => l.startsWith("Strict service-token mode: off."))).toBe(true);
		expect(lines).toContain("  You log in with: one-time PIN.");
		expect(lines.some((l) => l.includes("No GitHub login"))).toBe(true);
		expect([...fake.apps.values()][0]?.allowed_idps).toEqual(["idp-pin"]);
	});

	it("refuses a state file made for another hostname", async () => {
		await run();
		await expect(
			setup({
				hostname: "other.example.com",
				ownerEmail,
				accountId,
				home,
				cloudflare: new Cloudflare({ apiToken, accountId, baseUrl: fake.baseUrl }),
				wrangler: async () => {},
				log: () => {},
			}),
		).rejects.toThrow(/teardown/);
	});
});
