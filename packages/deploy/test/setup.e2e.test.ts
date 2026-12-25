// End to end: the real setup command, run as the owner runs it, against a fake Cloudflare API and a stand-in
// `wrangler` that both record what they were asked, in one trail. Then `otto link` reads what setup left.
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { startFakeAccess } from "../../host-cloudflare/test/fake-access.ts";
import { freePort, start, config as testWorkerConfig, wranglerBin } from "../../host-cloudflare/test/processes.ts";
import { startFakeCloudflare } from "./fake-cloudflare.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const setupCli = join(root, "packages/deploy/src/setup-cli.ts");
const fakeWrangler = join(root, "packages/deploy/test/fake-wrangler.ts");
const ottoCli = join(root, "packages/factory-bridge/src/cli.ts");

const accountId = "acc-e2e";
const apiToken = "cf-e2e-api-token-0123456789";
const hostname = "otto.example.com";
const ownerEmail = "owner@example.com";

type Run = { code: number | null; stdout: string; stderr: string };

describe("npm run setup", () => {
	let fake: Awaited<ReturnType<typeof startFakeCloudflare>>;
	let home: string;

	/** The setup command, with `input` on stdin for whatever it asks. */
	const setup = (args: string[], { env = {}, input = "" }: { env?: Record<string, string>; input?: string } = {}) =>
		new Promise<Run>((resolve) => {
			const child = spawn(process.execPath, [setupCli, ...args], {
				cwd: root,
				env: {
					...process.env,
					CLOUDFLARE_API_TOKEN: "",
					CLOUDFLARE_ACCOUNT_ID: "",
					OTTO_HOME: home,
					OTTO_CLOUDFLARE_API_URL: fake.baseUrl,
					OTTO_WRANGLER: fakeWrangler,
					OTTO_SETUP_WAIT_SECONDS: "0",
					FAKE_WRANGLER_REPORT: `${new URL(fake.baseUrl).origin}/__wrangler`,
					...env,
				},
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.stdin.end(input);
			child.on("exit", (code) => resolve({ code, stdout, stderr }));
		});
	const flags = ["--hostname", hostname, "--email", ownerEmail, "--account-id", accountId];
	const withToken = { env: { CLOUDFLARE_API_TOKEN: apiToken } };
	const deployCall = () =>
		fake.calls.find((call) => call.method === "WRANGLER")?.body as {
			args: string[];
			apiToken: string | null;
			accountId: string | null;
		};

	beforeEach(async () => {
		fake = await startFakeCloudflare({ accountId, apiToken });
		home = mkdtempSync(join(tmpdir(), "otto-"));
	});
	afterEach(async () => {
		await fake.close();
		rmSync(home, { recursive: true, force: true });
	});

	it("asks for what it isn't given, makes the token and the app, then deploys to the hostname alone", async () => {
		// Everything typed in, as the owner would: hostname, email, account, then the API token (hidden).
		const run = await setup([], { input: `https://${hostname}/\n${ownerEmail}\n${accountId}\n${apiToken}\n` });
		expect(run.stderr).not.toContain(apiToken);
		expect(run.code, run.stderr).toBe(0);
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
		const [token] = [...fake.tokens.values()];
		const [app] = [...fake.apps.values()];
		expect(app).toMatchObject({
			type: "self_hosted",
			domain: hostname,
			allowed_idps: ["idp-github", "idp-pin"],
			app_launcher_visible: false,
		});
		expect(app?.policies).toMatchObject([
			{ decision: "non_identity", include: [{ service_token: { token_id: token?.id } }] },
			{ decision: "allow", include: [{ email: { email: ownerEmail } }] },
		]);
		const deploy = deployCall();
		expect(deploy.args).toEqual([
			"deploy",
			"--config",
			join(root, "packages/host-cloudflare/wrangler.jsonc"),
			"--domain",
			hostname,
			"--var",
			"ACCESS_ISSUER:https://team.cloudflareaccess.com",
			"--var",
			`ACCESS_AUD:${app?.aud}`,
			"--var",
			`OTTO_OWNER_EMAIL:${ownerEmail}`,
			"--var",
			`OTTO_BRIDGE_CLIENT_ID:${token?.client_id}`,
			"--var",
			`OTTO_DEPLOY_ID:${JSON.parse(readFileSync(join(home, "cloudflare.json"), "utf8")).worker.deployId}`,
		]);
		// wrangler gets the API token in its environment, as it reads it, not on its command line.
		expect(deploy).toMatchObject({ apiToken, accountId });
		expect(run.stdout).toContain("Strict service-token mode: on.");
		expect(run.stdout).toContain("You log in with: GitHub or one-time PIN.");
		// What's left to the owner: the key of the model's provider, Anthropic's by default or OpenAI's, then the link.
		const next = run.stdout.slice(run.stdout.indexOf("Next:\n"));
		const secretPut = (name: string) => `npx wrangler secret put ${name} -c packages/host-cloudflare/wrangler.jsonc`;
		expect(next).toContain(secretPut("ANTHROPIC_API_KEY"));
		expect(next).toContain("anthropic/claude-sonnet-5-5");
		expect(next).toContain(secretPut("OPENAI_API_KEY"));
		expect(next).toContain('"OTTO_MODEL": "openai/gpt-6.2-sol"');
		expect(next).toContain("run setup again");
		expect(next).toContain("npm run otto -- link");
		// Access in front of the hostname now lets the bridge's token in, and nothing else without a login.
		expect(
			fake.admits(hostname, { clientId: token?.client_id as string, clientSecret: token?.client_secret as string }),
		).toBe(101);
		expect(fake.admits(hostname, { clientId: token?.client_id as string, clientSecret: "nope" })).toBe(401);
		expect(fake.admits(hostname)).toBe(302);
	});

	it("keeps the API token off disk and the token's secret in the 0600 credentials file only", async () => {
		const run = await setup(flags, withToken);
		expect(run.code, run.stderr).toBe(0);
		const [token] = [...fake.tokens.values()];
		const files = readdirSync(home);
		expect(files.sort()).toEqual(["cloudflare.json", "credentials.json"]);
		for (const file of files) {
			const text = readFileSync(join(home, file), "utf8");
			expect(text).not.toContain(apiToken);
			expect(statSync(join(home, file)).mode & 0o777).toBe(0o600);
			if (file !== "credentials.json") expect(text).not.toContain(token?.client_secret);
		}
		expect(`${run.stdout}${run.stderr}`).not.toContain(token?.client_secret);
		expect(`${run.stdout}${run.stderr}`).not.toContain(apiToken);
		const state = JSON.parse(readFileSync(join(home, "cloudflare.json"), "utf8"));
		expect(state).toMatchObject({
			accountId,
			hostname,
			serviceToken: { id: token?.id, clientId: token?.client_id },
			app: { id: [...fake.apps.keys()][0] },
		});
	});

	it("run again, reuses its token and app and makes no duplicates", async () => {
		expect((await setup(flags, withToken)).code).toBe(0);
		const credentials = readFileSync(join(home, "credentials.json"), "utf8");
		const firstDeploy = deployCall().args;
		fake.calls.length = 0;
		const again = await setup(flags, withToken);
		expect(again.code, again.stderr).toBe(0);
		expect(fake.tokens.size).toBe(1);
		expect(fake.apps.size).toBe(1);
		expect(fake.trail().filter((call) => call.startsWith("POST") || call.startsWith("PUT"))).toEqual([]);
		expect(again.stdout).toContain("Reusing the service token");
		expect(again.stdout).toContain("Reusing the Access app");
		expect(readFileSync(join(home, "credentials.json"), "utf8")).toBe(credentials);
		expect(deployCall().args).toEqual(firstDeploy);
	});

	it("stops before deploying when making the app fails, with Cloudflare's error", async () => {
		fake.failing.set("POST /access/apps", { status: 403, code: 10000, message: "Authentication error" });
		const run = await setup(flags, withToken);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("POST /accounts/acc-e2e/access/apps failed (HTTP 403): [10000] Authentication error");
		expect(fake.trail()).not.toContain("WRANGLER deploy");
		// Run again once it would work: it finishes the job with the token it already made.
		fake.failing.clear();
		const again = await setup(flags, withToken);
		expect(again.code, again.stderr).toBe(0);
		expect(fake.tokens.size).toBe(1);
		expect(fake.trail().filter((call) => call === "WRANGLER deploy")).toHaveLength(1);
	});

	it("stops before deploying when making the token fails", async () => {
		fake.failing.set("POST /access/service_tokens", { status: 500, code: 10001, message: "Internal error" });
		const run = await setup(flags, withToken);
		expect(run.code).toBe(1);
		expect(fake.trail()).toEqual([
			"GET /access/organizations",
			"GET /access/identity_providers",
			"POST /access/service_tokens",
		]);
	});

	it("says clearly when Zero Trust isn't set up", async () => {
		fake.org = null;
		const run = await setup(flags, withToken);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("Set up Zero Trust first");
		expect(fake.trail()).toEqual(["GET /access/organizations"]);
	});

	it("reports a failed deploy and exits non-zero", async () => {
		const run = await setup(flags, { env: { CLOUDFLARE_API_TOKEN: apiToken, FAKE_WRANGLER_EXIT: "1" } });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("wrangler deploy failed");
	});

	it("shows its usage", async () => {
		const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) =>
			execFile(process.execPath, [setupCli, "--help"], (error, stdout) =>
				error ? reject(error) : resolve({ stdout }),
			),
		);
		expect(stdout).toContain("CLOUDFLARE_API_TOKEN");
	});
});

/**
 * The internet between the bridge and the owner's hostname, played locally: an HTTPS proxy (the bridge's environment
 * sends `wss://` through it, as Node does with `HTTPS_PROXY`) that answers CONNECT for the hostname, ends TLS with a
 * certificate made for it (trusted through `NODE_EXTRA_CA_CERTS`), and hands the stream to Access at `accessPort`.
 */
async function startHostname(hostname: string, accessPort: number, dir: string) {
	const key = join(dir, "key.pem");
	const cert = join(dir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			"1",
			"-subj",
			`/CN=${hostname}`,
			"-addext",
			`subjectAltName=DNS:${hostname}`,
			"-addext",
			"basicConstraints=critical,CA:true",
		],
		{ stdio: "ignore" },
	);
	const connects: string[] = [];
	const proxy: Server = createServer((_request, response) => response.writeHead(405).end());
	proxy.on("connect", (request, client, head) => {
		connects.push(request.url ?? "");
		if (request.url !== `${hostname}:443`) return void client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length) client.unshift(head);
		const tls = new TLSSocket(client, { isServer: true, key: readFileSync(key), cert: readFileSync(cert) });
		const access = connect(accessPort, "127.0.0.1");
		tls.pipe(access).pipe(tls);
		tls.on("error", () => access.destroy());
		access.on("error", () => tls.destroy());
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	return {
		connects,
		ca: cert,
		proxyUrl: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
		close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
	};
}

describe("after setup, otto link", () => {
	const cleanups: Array<() => unknown> = [];
	const children: Array<ReturnType<typeof start>> = [];
	afterEach(async () => {
		for (const child of children.splice(0)) child.kill();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("links to Otto through Access with what setup left it, and nothing else", async () => {
		beforeEachFailure(children);
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		const dir = mkdtempSync(join(tmpdir(), "otto-tls-"));
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		cleanups.push(() => {
			for (const d of [home, dir, state]) rmSync(d, { recursive: true, force: true });
		});
		const cloudflare = await startFakeCloudflare({ accountId, apiToken });
		cleanups.push(() => cloudflare.close());

		// Setup, run for real against the fake API, with the stand-in wrangler recording its deploy.
		const run = await new Promise<Run>((resolve) => {
			const child = spawn(process.execPath, [setupCli, "--hostname", hostname, "--email", ownerEmail], {
				cwd: root,
				env: {
					...process.env,
					CLOUDFLARE_API_TOKEN: apiToken,
					CLOUDFLARE_ACCOUNT_ID: accountId,
					OTTO_HOME: home,
					OTTO_CLOUDFLARE_API_URL: cloudflare.baseUrl,
					OTTO_WRANGLER: fakeWrangler,
					OTTO_SETUP_WAIT_SECONDS: "0",
					FAKE_WRANGLER_REPORT: `${new URL(cloudflare.baseUrl).origin}/__wrangler`,
				},
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.stdin.end();
			child.on("exit", (code) => resolve({ code, stdout, stderr }));
		});
		expect(run.code, run.stderr).toBe(0);

		// The Worker as setup deployed it: the vars it passed to `wrangler deploy`, on the real Worker under
		// `wrangler dev`. Only the issuer moves from the team's domain to the fake Access's, which serves the keys.
		const deploy = cloudflare.calls.find((call) => call.method === "WRANGLER")?.body as { args: string[] };
		const vars = Object.fromEntries(
			deploy.args.flatMap((arg, i) => (deploy.args[i - 1] === "--var" ? [arg.split(/:(.*)/s).slice(0, 2)] : [])),
		) as Record<string, string>;
		expect(Object.keys(vars).sort()).toEqual([
			"ACCESS_AUD",
			"ACCESS_ISSUER",
			"OTTO_BRIDGE_CLIENT_ID",
			"OTTO_DEPLOY_ID",
			"OTTO_OWNER_EMAIL",
		]);
		const port = await freePort();
		const access = await startFakeAccess({ audience: vars.ACCESS_AUD as string, target: port });
		cleanups.push(() => access.close());
		// Access knows the service tokens Cloudflare made: setup's, with the secret Cloudflare issued.
		for (const token of cloudflare.tokens.values()) access.serviceToken(token.client_id, token.client_secret);
		const host = start({
			name: "wrangler dev",
			args: [
				wranglerBin,
				"dev",
				"-c",
				testWorkerConfig,
				"--ip",
				"127.0.0.1",
				"--port",
				String(port),
				"--inspector-port",
				String(await freePort()),
				"--persist-to",
				state,
				"--show-interactive-dev-session=false",
				...Object.entries({ ...vars, ACCESS_ISSUER: access.issuer }).flatMap(([k, v]) => ["--var", `${k}:${v}`]),
			],
			env: { WRANGLER_SEND_METRICS: "false" },
		});
		children.push(host);
		await host.until("Ready on");
		const internet = await startHostname(hostname, access.port, dir);
		cleanups.push(() => internet.close());

		// `otto link` with only OTTO_HOME: no URL, no token. The proxy and CA stand in for the internet, not for Otto.
		const network = {
			OTTO_HOME: home,
			OTTO_URL: "",
			OTTO_ACCESS_CLIENT_ID: "",
			OTTO_ACCESS_CLIENT_SECRET: "",
			NODE_USE_ENV_PROXY: "1",
			HTTPS_PROXY: internet.proxyUrl,
			https_proxy: internet.proxyUrl,
			NO_PROXY: "",
			no_proxy: "",
			NODE_EXTRA_CA_CERTS: internet.ca,
		};
		const bridge = start({ name: "otto link", args: [ottoCli, "link"], env: network });
		children.push(bridge);
		await bridge.until(`linked to Otto at wss://${hostname}/bridge`, 30_000);
		// Through the hostname, past Access with the service token (101), and welcomed by Otto: a line gets its answer.
		expect(internet.connects).toContain(`${hostname}:443`);
		const [token] = [...cloudflare.tokens.values()];
		expect(access.upgrades).toContainEqual({ clientId: token?.client_id, status: 101 });
		const said = await new Promise<{ stdout: string }>((resolve, reject) =>
			execFile(
				process.execPath,
				[ottoCli, "say", "hello"],
				{ cwd: root, env: { ...process.env, ...network } },
				(e, stdout) => (e ? reject(e) : resolve({ stdout })),
			),
		);
		expect(said.stdout).toBe('heard "hello" (line 1)\n');
		expect(bridge.output()).not.toContain(token?.client_secret);
	});
});

function beforeEachFailure(children: Array<ReturnType<typeof start>>) {
	onTestFailed(() => {
		for (const child of children) {
			process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
		}
	});
}
