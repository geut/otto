// End to end for Otto reading GitHub as a GitHub App: a real workerd under `wrangler dev` hosts Otto with the App's
// settings and no OTTO_GITHUB_TOKEN, and a fake GitHub on loopback mints installation tokens for a JWT signed by the
// App's key and takes nothing else. Every line is said with the real `otto say`, with no `otto link` running.
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { type FakeGitHub, type FakeGitHubApp, startFakeGitHub } from "./fake-github.ts";
import { cli, config, freePort, root, start, wranglerBin } from "./processes.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
/** As the App's page downloads it. */
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const OTHER_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
	type: "pkcs1",
	format: "pem",
}) as string;
const HOUR = 60 * 60 * 1000;

const INSTALLATION = "GET /app/installations/987654";
const MINT = "POST /app/installations/987654/access_tokens";
const ISSUE_ROUTE = "/repos/geut/otto/issues/20";
const ISSUE = {
	number: 20,
	title: "Otto reads GitHub",
	state: "open",
	user: { login: "dpaez" },
	labels: [],
	created_at: "2026-12-03T14:34:33Z",
	updated_at: "2026-12-21T14:03:52Z",
	closed_at: null,
	comments: 0,
	html_url: "https://github.com/geut/otto/issues/20",
	body: "Read as the App.",
};

describe("Otto reads GitHub as a GitHub App, with no bridge linked", () => {
	const dirs: string[] = [];
	const hosts: Array<ReturnType<typeof start>> = [];
	const replies: string[] = [];
	/** Every bearer GitHub was sent: the JWTs and the installation tokens. */
	const bearers = new Set<string>();
	const app: FakeGitHubApp = {
		appId: "123456",
		installationId: "987654",
		publicKey,
		owner: "geut",
		repos: ["otto"],
		tokenLifeMs: HOUR,
	};
	let port: number;
	let state: string;
	let home: string;
	let github: FakeGitHub;

	/** Start workerd with the App's settings and these over them, in an env file, as `.dev.vars` would hold them. */
	const startHost = async (over: Record<string, string | undefined> = {}) => {
		const last = hosts.at(-1);
		if (last !== undefined && last.child.exitCode === null && last.child.signalCode === null) {
			const exited = new Promise((resolve) => last.child.once("exit", resolve));
			last.kill();
			await exited;
		}
		const settings = {
			OTTO_GITHUB_API_URL: github.url,
			OTTO_GITHUB_APP_ID: "123456",
			OTTO_GITHUB_APP_INSTALLATION_ID: "987654",
			OTTO_GITHUB_APP_PRIVATE_KEY: PKCS1,
			OTTO_GITHUB_REPOS: "geut/otto",
			...over,
		};
		const envFile = join(home, `github-${hosts.length}.env`);
		writeFileSync(
			envFile,
			Object.entries(settings)
				.map(([name, value]) => (value === undefined ? "" : `${name}="${value.trim()}"\n`))
				.join(""),
		);
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", state, "--env-file", envFile);
		const host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		hosts.push(host);
		await host.until("Ready on");
	};

	/** What `otto say` prints for this line. */
	const say = async (line: string) => {
		const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "say", line], {
			cwd: root,
			env: { ...process.env, OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` },
		});
		replies.push(stdout, stderr);
		return stdout;
	};
	/** The requests GitHub got since the last look. */
	const requested = () => {
		const requests = github.requests.splice(0);
		for (const { headers } of requests) bearers.add((headers.authorization ?? "").replace("Bearer ", ""));
		return requests;
	};
	const routes = () => requested().map(({ method, path }) => `${method} ${path}`);

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		github = await startFakeGitHub(app);
		github.set(ISSUE_ROUTE, { body: ISSUE });
		await startHost();
	});

	beforeEach(() => {
		requested();
		app.tokenLifeMs = HOUR;
		app.installationId = "987654";
		app.owner = "geut";
		onTestFailed(() => {
			for (const host of hosts) process.stderr.write(`\n----- ${host.name} -----\n${host.output()}\n-----\n`);
		});
	});

	afterAll(async () => {
		for (const host of hosts) host.kill();
		await github?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("reads an issue with a token narrowed to the approved repository and four permissions", async () => {
		const reply = await say("what does geut/otto#20 say?");
		expect(reply).toContain('Issue geut/otto#20: "Otto reads GitHub"');
		expect(reply).toContain('"Read as the App."');
		const requests = requested();
		expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([INSTALLATION, MINT, `GET ${ISSUE_ROUTE}`]);
		expect(requests[1]?.body).toEqual({
			repositories: ["otto"],
			permissions: { metadata: "read", issues: "write", pull_requests: "read", checks: "read" },
		});
		expect(requests[2]?.headers.authorization).toBe(`Bearer ${github.tokens.at(-1)}`);
	});

	it("mints again only for a token near its expiry, or once GitHub rejects it", async () => {
		// Tokens that last a minute are always within the margin: each read replaces the last one.
		github.revokeTokens();
		app.tokenLifeMs = 60_000;
		await say("what does geut/otto#20 say? (rejected: a short one)");
		requested();
		await say("what does geut/otto#20 say? (near its expiry: a short one again)");
		expect(routes()).toEqual([INSTALLATION, MINT, `GET ${ISSUE_ROUTE}`]);
		app.tokenLifeMs = HOUR;
		await say("what does geut/otto#20 say? (near its expiry: an hour's)");
		expect(routes()).toEqual([INSTALLATION, MINT, `GET ${ISSUE_ROUTE}`]);
		await say("what does geut/otto#20 say? (still good)");
		expect(routes()).toEqual([`GET ${ISSUE_ROUTE}`]);
		github.revokeTokens();
		expect(await say("what does geut/otto#20 say? (rejected)")).toContain('"Read as the App."');
		expect(routes()).toEqual([`GET ${ISSUE_ROUTE}`, INSTALLATION, MINT, `GET ${ISSUE_ROUTE}`]);
	});

	it("reads a pull request, each failing check with its link, and asks for no commit statuses", async () => {
		const sha = "0123456789abcdef0123456789abcdef01234567";
		const pr = "/repos/geut/otto/pulls/24";
		const runs = `/repos/geut/otto/commits/${sha}/check-runs?per_page=100`;
		const link = "https://github.com/geut/otto/actions/runs/1/job/2";
		github.set(pr, {
			body: { ...ISSUE, title: "Otto's object", mergeable: true, base: { ref: "main" }, head: { ref: "x", sha } },
		});
		github.set(`${pr}/reviews?per_page=100&page=1`, { body: [] });
		const comments = `${pr}/comments?sort=created&direction=desc&per_page=10`;
		const discussion = "https://github.com/geut/otto/pull/24#discussion_r1";
		github.set(comments, {
			body: [
				{
					user: { login: "tinchoz49" },
					path: "src/otto.ts",
					line: 42,
					created_at: "2026-12-10T11:00:00Z",
					body: "Close it.",
					html_url: discussion,
				},
			],
		});
		github.set(runs, {
			body: {
				total_count: 101,
				check_runs: Array.from({ length: 100 }, (_, i) => ({
					name: `unit ${i}`,
					status: "completed",
					conclusion: "success",
				})),
			},
		});
		// The only failing one is on the second page.
		github.set(`${runs}&page=2`, {
			body: {
				total_count: 101,
				check_runs: [{ name: "e2e", status: "completed", conclusion: "failure", html_url: link }],
			},
		});
		const reply = await say("can geut/otto#24 merge?");
		expect(reply).toContain(`Pull request geut/otto#24: "Otto's object"`);
		expect(reply).toContain("Checks on the head commit: failing (100 success, 1 failure)");
		expect(reply).toContain(`- "e2e": completed, failure; link: "${link}"`);
		expect(reply).toContain(
			`- tinchoz49 on "src/otto.ts" line 42 at 2026-12-10T11:00:00Z: "Close it."; url: ${discussion}`,
		);
		expect(reply).toContain("Commit statuses: not read, because Otto's GitHub App isn't given that permission.");
		expect(
			routes()
				.filter((route) => route !== MINT && route !== INSTALLATION)
				.sort(),
		).toEqual(
			[
				`GET ${pr}`,
				`GET ${pr}/reviews?per_page=100&page=1`,
				`GET ${comments}`,
				`GET ${runs}`,
				`GET ${runs}&page=2`,
			].sort(),
		);
	});

	it("names the inline review comments when they can't be read", async () => {
		const comments = "/repos/geut/otto/pulls/24/comments?sort=created&direction=desc&per_page=10";
		github.set(comments, { status: 502 });
		const reply = await say("can geut/otto#24 merge? (no review comments)");
		expect(reply).toContain("Inline review comments: couldn't be read. github_error: ");
		expect(reply).toContain("Checks on the head commit: failing");
	});

	it("finds issues and pull requests in the approved repository, and shows none from another", async () => {
		const item = (number: number, repo: string, over = {}) => ({
			...ISSUE,
			number,
			title: `The follower is flaky in ${repo}`,
			html_url: `https://github.com/${repo}/issues/${number}`,
			repository_url: `${github.url}/repos/${repo}`,
			...over,
		});
		const merged = { state: "closed", pull_request: { merged_at: "2026-12-20T10:00:00Z" } };
		github.set("/search/issues", {
			body: { total_count: 3, items: [item(8, "geut/otto"), item(53, "geut/otto", merged), item(1, "other/private")] },
		});
		const reply = await say("find flaky follower on github");
		expect(reply).toContain('- geut/otto#8 (issue, open): "The follower is flaky in geut/otto"; author: dpaez');
		expect(reply).toContain("url: https://github.com/geut/otto/issues/8\n");
		expect(reply).toContain("- geut/otto#53 (pull request, merged): ");
		expect(reply).not.toContain("other/private");
		const search = new URL(requested().at(-1)?.path ?? "", github.url);
		expect(search.pathname).toBe("/search/issues");
		expect(search.searchParams.get("q")).toBe("(repo:geut/otto) (is:issue OR is:pr) (flaky follower)");
	});

	it.each(["repo:other/private", "org:other", "user:someone", "x) OR (y"])(
		"refuses a search for %s, and sends GitHub nothing",
		async (words) => {
			expect(await say(`find ${words} on github`)).toMatch(/github_search failed: refused_query: /);
			expect(requested()).toEqual([]);
		},
	);

	it("refuses a repository that isn't approved, naming those that are, and sends GitHub nothing", async () => {
		expect(await say("what does geut/other#1 say?")).toMatch(/refused_repo: .*The approved repositories: geut\/otto\./);
		expect(await say("can other/otto#1 merge?")).toMatch(/refused_repo: /);
		expect(requested()).toEqual([]);
	});

	it("says the App was uninstalled", async () => {
		github.revokeTokens();
		app.installationId = undefined;
		expect(await say("what does geut/otto#20 say? (uninstalled)")).toMatch(/app_not_installed: .*it was uninstalled/);
	});

	it("asks for no token when the installation is another owner's, though it has a repository of the same name", async () => {
		github.revokeTokens();
		app.owner = "someone-else";
		expect(await say("what does geut/otto#20 say? (another owner's)")).toMatch(
			/app_wrong_owner: .*OTTO_GITHUB_APP_INSTALLATION_ID/,
		);
		expect(routes().filter((route) => route === MINT)).toEqual([]);
	});

	it("reads with a PKCS#8 key too", async () => {
		await startHost({ OTTO_GITHUB_APP_PRIVATE_KEY: PKCS8 });
		expect(await say("what does geut/otto#20 say? (PKCS#8)")).toContain('"Read as the App."');
	});

	it.each([
		[
			"a missing setting",
			{ OTTO_GITHUB_APP_INSTALLATION_ID: undefined },
			/app_misconfigured: OTTO_GITHUB_APP_INSTALLATION_ID isn't set/,
			0,
		],
		["a rejected key", { OTTO_GITHUB_APP_PRIVATE_KEY: OTHER_KEY }, /app_rejected: .*OTTO_GITHUB_APP_PRIVATE_KEY/, 1],
		[
			"a repository it isn't installed on",
			{ OTTO_GITHUB_REPOS: "geut/otto,geut/private" },
			/app_not_granted: .*a repository in OTTO_GITHUB_REPOS isn't one the App is installed on/,
			2,
		],
	])("with %s, says so, and the Worker still answers", async (name, over, reply, requests) => {
		await startHost(over);
		expect(await say(`what does geut/otto#20 say? (${name})`)).toMatch(reply);
		expect(requested()).toHaveLength(requests);
		expect(await say(`hello after ${name}`)).toContain(`heard "hello after ${name}"`);
		expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
	});

	it("showed the key, a JWT or a token nowhere: not in a reply, the stored Conversation, or the Worker's output", async () => {
		requested();
		expect([...bearers].filter((bearer) => bearer.startsWith("ey")).length).toBeGreaterThan(0);
		expect(github.tokens.length).toBeGreaterThan(0);
		// The object's SQLite holds the Conversation, and would hold a token kept by mistake.
		const { stdout: found } = await promisify(execFile)("grep", ["-rlaF", "Read as the App.", state]);
		expect(found).not.toBe("");
		const shown = [...replies, ...hosts.map((host) => host.output())].join("\n");
		const keyLines = [PKCS1, PKCS8, OTHER_KEY].flatMap((key) => key.trim().split("\n").slice(1, -1));
		for (const secret of [...bearers, ...github.tokens, ...keyLines.filter((line) => line.length === 64)]) {
			expect(shown).not.toContain(secret);
			// `grep` exits 1 when it finds nothing.
			await expect(promisify(execFile)("grep", ["-rlaF", "-e", secret, state])).rejects.toMatchObject({ code: 1 });
		}
	});
});
