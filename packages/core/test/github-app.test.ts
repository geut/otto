// Otto reading GitHub as a GitHub App: its settings, its JWT and installation tokens, the approved repositories, and the
// reads made with them, on a fake GitHub that hands out tokens and takes only the current ones.
import { generateKeyPairSync, verify } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubReads, githubClient, githubFailureText } from "../src/github.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const PAT = "github_pat_11AAAAAAA0secretSECRETsecret_0123456789abcdefXYZ";
const APP = { appId: "123456", installationId: "987654", privateKey: PKCS1, repos: "geut/otto" };
const NOW = Date.parse("2026-12-28T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const INSTALLATION = "/app/installations/987654";
const MINT = "/app/installations/987654/access_tokens";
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
	body: "As the App.",
};

type Request = { method: string; path: string; headers: Record<string, string>; redirect: unknown; body: unknown };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * A client on a fake GitHub with a clock the test moves. GitHub mints `ghs_token1`, `ghs_token2`, … for an hour each, and
 * a route answers only the last one; `revoke()` ends it. `mint` replaces its answer to the token request, and
 * `installation` the one about the installation, which is geut's.
 */
function fakeApp(
	routes: Record<string, () => Response> = { [ISSUE_ROUTE]: () => json(ISSUE) },
	options: Partial<Parameters<typeof githubClient>[0]> & {
		mint?: () => Response | Promise<Response>;
		installation?: () => Response;
	} = {},
) {
	const { mint, installation = () => json({ account: { login: "geut" } }), ...client } = options;
	const clock = { now: NOW };
	const requests: Request[] = [];
	let minted = 0;
	let valid = "";
	const github = githubClient({
		app: APP,
		now: () => clock.now,
		fetch: async (input, init) => {
			const url = new URL(input);
			const path = `${url.pathname}${url.search}`;
			const headers = Object.fromEntries(new Headers(init.headers).entries());
			const body = init.body === undefined ? undefined : JSON.parse(init.body as string);
			requests.push({ method: init.method ?? "", path, headers, redirect: init.redirect, body });
			if (path === INSTALLATION) return installation();
			if (path.endsWith("/access_tokens")) {
				if (mint !== undefined) return mint();
				valid = `ghs_token${++minted}_0123456789abcdef`;
				return json({ token: valid, expires_at: new Date(clock.now + HOUR).toISOString() }, 201);
			}
			if (headers.authorization !== `Bearer ${valid}`) return new Response("", { status: 401 });
			return routes[path]?.() ?? new Response("", { status: 404 });
		},
		...client,
	});
	const mints = () => requests.filter((request) => request.path.endsWith("/access_tokens"));
	return { github, requests, mints, clock, revoke: () => (valid = "") };
}

const jwtOf = (request: Request | undefined) => (request?.headers.authorization ?? "").replace("Bearer ", "");

const open: Otto[] = [];
afterEach(async () => {
	for (const otto of open.splice(0)) await otto.close();
});

/** Have the scripted model call `tool` with `ref`: its reply, and everything the Conversation stored. */
async function ask(github: GitHubReads, tool: "github_issue" | "github_pull_request", ref: string) {
	const storage = new MemoryStorage();
	const otto = await Otto.open({
		storage,
		models: echoModels({ toolCalls: [{ line: /^read/, tool, args: () => ({ ref }) }] }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		github,
	});
	open.push(otto);
	const outcome = await otto.say({ sayId: toSayId("s1"), text: "read" });
	const conversations = await storage.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT);
	const pages = await Promise.all(
		conversations.items.map(({ id }) =>
			storage.scanEntries({ conversationId: id }, 100, undefined, BACKGROUND_CONTEXT),
		),
	);
	return { text: (outcome as { text: string }).text, stored: JSON.stringify(pages.map((page) => page.items)) };
}

describe("the App's installation token", () => {
	it.each([
		["PKCS#1, as GitHub's page downloads", PKCS1],
		["PKCS#8", PKCS8],
		["with CRLF line breaks", PKCS1.replace(/\n/g, "\r\n")],
		["with escaped line breaks", PKCS1.trim().replace(/\n/g, "\\n")],
	])("is minted with a JWT signed by the key: %s", async (_name, key) => {
		const { github, requests } = fakeApp(undefined, { app: { ...APP, privateKey: key } });
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
		const [header = "", payload = "", signature = ""] = jwtOf(requests[0]).split(".");
		const signed = verify(
			"RSA-SHA256",
			Buffer.from(`${header}.${payload}`),
			publicKey,
			Buffer.from(signature, "base64url"),
		);
		expect(signed).toBe(true);
		expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
		expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
			iss: "123456",
			iat: NOW / 1000 - 60,
			exp: NOW / 1000 + 540,
		});
	});

	it("is asked for exactly the approved repositories and four permissions, and then used for the read", async () => {
		const { github, requests } = fakeApp(undefined, {
			app: { ...APP, repos: " geut/otto, Geut/factory-skills ,geut/otto" },
		});
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
		expect(requests).toEqual([
			expect.objectContaining({ method: "GET", path: INSTALLATION, redirect: "manual", body: undefined }),
			{
				method: "POST",
				path: MINT,
				headers: {
					authorization: expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/),
					accept: "application/vnd.github+json",
					"content-type": "application/json",
					"user-agent": "otto",
					"x-github-api-version": expect.any(String),
				},
				redirect: "manual",
				body: {
					repositories: ["otto", "factory-skills"],
					permissions: { metadata: "read", issues: "write", pull_requests: "read", checks: "read" },
				},
			},
			expect.objectContaining({
				method: "GET",
				path: ISSUE_ROUTE,
				headers: expect.objectContaining({ authorization: "Bearer ghs_token1_0123456789abcdef" }),
			}),
		]);
	});

	it("is used again until five minutes before it expires, then replaced", async () => {
		const { github, mints, clock } = fakeApp();
		await github.issue("geut/otto#20");
		clock.now = NOW + 55 * MINUTE - 1;
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
		expect(mints()).toHaveLength(1);
		clock.now = NOW + 55 * MINUTE;
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
		expect(mints()).toHaveLength(2);
	});

	it("is shared by reads under way together", async () => {
		const { github, mints } = fakeApp();
		const results = await Promise.all([1, 2, 3].map(() => github.issue("geut/otto#20")));
		expect(results.every((result) => result.ok)).toBe(true);
		expect(mints()).toHaveLength(1);
	});

	it("is replaced once when GitHub rejects it, and the read succeeds", async () => {
		const { github, mints, revoke } = fakeApp();
		await github.issue("geut/otto#20");
		revoke();
		const results = await Promise.all([1, 2].map(() => github.issue("geut/otto#20")));
		expect(results.every((result) => result.ok)).toBe(true);
		expect(mints()).toHaveLength(2);
	});

	it("when the new one is rejected too, fails without another try", async () => {
		const { github, requests } = fakeApp({ [ISSUE_ROUTE]: () => new Response("", { status: 401 }) });
		expect(await github.issue("geut/otto#20")).toEqual({ ok: false, failure: { kind: "unauthorized" } });
		expect(requests.map(({ path }) => path)).toEqual([
			INSTALLATION,
			MINT,
			ISSUE_ROUTE,
			INSTALLATION,
			MINT,
			ISSUE_ROUTE,
		]);
	});

	it.each([
		[() => json({}, 401), /^app_rejected: .*OTTO_GITHUB_APP_PRIVATE_KEY.*OTTO_GITHUB_APP_ID/],
		[() => json({}, 404), /^app_not_installed: .*uninstalled, or OTTO_GITHUB_APP_INSTALLATION_ID is wrong/],
		[() => json({ message: "This installation has been suspended" }, 403), /^app_suspended: /],
		[() => json({}, 422), /^app_not_granted: .*a repository in OTTO_GITHUB_REPOS.*or the installation doesn't grant/],
		[() => json({}, 429), /^rate_limited: /],
		[() => json({}, 502), /^github_error: .*HTTP 502/],
		[() => json({ token: "ghs_x", expires_at: "soon" }, 201), /^unexpected_shape: /],
		[() => json({ expires_at: "2026-12-28T13:00:00Z" }, 201), /^unexpected_shape: /],
		[() => Promise.reject(new Error("down")), /^unreachable: /],
	])("says why there is none, and reads nothing (%#)", async (mint, text) => {
		const { github, requests } = fakeApp(undefined, { mint });
		const result = await github.issue("geut/otto#20");
		if (result.ok) throw new Error("ok");
		expect(githubFailureText(result.failure, "issue", "app")).toMatch(text);
		expect(requests.map(({ path }) => path)).toEqual([INSTALLATION, MINT]);
	});

	it.each([
		// Another owner's installation, which may well have an `otto` repository too.
		[() => json({ account: { login: "someone-else" } }), /^app_wrong_owner: .*OTTO_GITHUB_APP_INSTALLATION_ID/],
		[() => json({ account: null }), /^unexpected_shape: /],
		[() => json({}, 401), /^app_rejected: /],
		[() => json({}, 404), /^app_not_installed: /],
	])("isn't asked for unless the installation is the approved owner's (%#)", async (installation, text) => {
		const { github, requests } = fakeApp(undefined, { installation });
		const result = await github.issue("geut/otto#20");
		if (result.ok) throw new Error("ok");
		expect(githubFailureText(result.failure, "issue", "app")).toMatch(text);
		expect(requests.map(({ path }) => path)).toEqual([INSTALLATION]);
	});

	it("takes the owner's login in any case", async () => {
		const { github } = fakeApp(undefined, { installation: () => json({ account: { login: "GEUT" } }) });
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
	});

	it("follows no redirect of the token request, and sends no JWT to a refused origin", async () => {
		const moved = fakeApp(undefined, {
			mint: () => new Response("", { status: 307, headers: { location: "https://evil.example" } }),
		});
		expect(await moved.github.issue("geut/otto#20")).toEqual({
			ok: false,
			failure: { kind: "redirected", status: 307 },
		});
		expect(moved.requests.map(({ path }) => path)).toEqual([INSTALLATION, MINT]);
		const refused = fakeApp(undefined, { apiUrl: "http://api.github.com" });
		expect(await refused.github.issue("geut/otto#20")).toMatchObject({ failure: { kind: "refused_origin" } });
		expect(refused.requests).toEqual([]);
	});
});

describe("the App's settings", () => {
	it.each([
		[{ appId: undefined }, "OTTO_GITHUB_APP_ID isn't set"],
		[{ installationId: "" }, "OTTO_GITHUB_APP_INSTALLATION_ID isn't set"],
		[{ privateKey: " \n" }, "OTTO_GITHUB_APP_PRIVATE_KEY isn't set"],
		[{ repos: " " }, "OTTO_GITHUB_REPOS isn't set"],
		[{ repos: " , " }, "OTTO_GITHUB_REPOS isn't a comma-separated list of owner/repo names"],
		[
			{ appId: undefined, privateKey: undefined, repos: undefined },
			"OTTO_GITHUB_APP_ID and OTTO_GITHUB_APP_PRIVATE_KEY and OTTO_GITHUB_REPOS aren't set",
		],
		[{ appId: "Iv1.value" }, "OTTO_GITHUB_APP_ID isn't a positive integer"],
		[{ installationId: "0" }, "OTTO_GITHUB_APP_INSTALLATION_ID isn't a positive integer"],
		[{ privateKey: "value" }, "OTTO_GITHUB_APP_PRIVATE_KEY isn't an RSA private key in PEM form"],
		[
			{ privateKey: "-----BEGIN PRIVATE KEY-----\ndmFsdWU=\n-----END PRIVATE KEY-----" },
			"OTTO_GITHUB_APP_PRIVATE_KEY isn't an RSA private key in PEM form",
		],
		[{ repos: "value" }, "OTTO_GITHUB_REPOS isn't a comma-separated list of owner/repo names"],
		[{ repos: "geut/value/x" }, "OTTO_GITHUB_REPOS isn't a comma-separated list of owner/repo names"],
		[{ repos: "geut/.." }, "OTTO_GITHUB_REPOS isn't a comma-separated list of owner/repo names"],
		[{ repos: "geut/otto,value/otto" }, "OTTO_GITHUB_REPOS names repositories of more than one owner"],
	])("%o: fails before any request, naming the setting and not its value", async (over, reason) => {
		// The token is set too: a broken App config never falls back to it.
		const { github, requests } = fakeApp(undefined, { app: { ...APP, ...over }, token: PAT });
		const { text } = await ask(github, "github_issue", "geut/otto#20");
		expect(text).toContain(`github_issue failed: app_misconfigured: ${reason}`);
		expect(text).not.toContain("value");
		expect(requests).toEqual([]);
	});

	it("with none set, reads with the token as before, and never asks for an installation token", async () => {
		const { github, requests } = fakeApp(undefined, {
			app: { appId: "", installationId: undefined, privateKey: "", repos: "" },
			token: PAT,
		});
		await github.issue("other/repo#1");
		expect(requests.map(({ path, headers }) => [path, headers.authorization])).toEqual([
			["/repos/other/repo/issues/1", `Bearer ${PAT}`],
		]);
	});

	it("with all set, never uses the token", async () => {
		const { github, requests } = fakeApp(undefined, { token: PAT });
		expect((await github.issue("geut/otto#20")).ok).toBe(true);
		expect(JSON.stringify(requests)).not.toContain(PAT);
	});
});

describe("the approved repositories", () => {
	it.each(["geut/other#1", "other/otto#1", "geut/otto2#1"])("refuse %s, sending GitHub nothing", async (ref) => {
		const { github, requests } = fakeApp(undefined, { app: { ...APP, repos: "geut/otto,geut/factory-skills" } });
		for (const tool of ["github_issue", "github_pull_request"] as const) {
			const { text } = await ask(github, tool, ref);
			expect(text).toContain(`${tool} failed: refused_repo: `);
			expect(text).toContain("The approved repositories: geut/otto, geut/factory-skills.");
		}
		expect(requests).toEqual([]);
	});

	it("match whatever the case, as GitHub's names do", async () => {
		const { github } = fakeApp({ "/repos/GEUT/Otto/issues/20": () => json(ISSUE) });
		expect((await github.issue("GEUT/Otto#20")).ok).toBe(true);
	});
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const PR_ROUTE = "/repos/geut/otto/pulls/24";
const REVIEWS_ROUTE = `${PR_ROUTE}/reviews?per_page=100&page=1`;
const REVIEW_COMMENTS_ROUTE = `${PR_ROUTE}/comments?sort=created&direction=desc&per_page=10`;
const RUNS_ROUTE = `/repos/geut/otto/commits/${SHA}/check-runs?per_page=100`;
const PR = {
	...ISSUE,
	number: 24,
	title: "Otto's object",
	mergeable: true,
	base: { ref: "main" },
	head: { ref: "factory/geut-otto-3", sha: SHA },
	html_url: "https://github.com/geut/otto/pull/24",
};
const run = (name: string, conclusion: string | null, urls = {}) => ({
	name,
	status: conclusion === null ? "in_progress" : "completed",
	conclusion,
	...urls,
});
const prRoutes = (runs: unknown[]) => ({
	[PR_ROUTE]: () => json(PR),
	[REVIEWS_ROUTE]: () => json([]),
	[REVIEW_COMMENTS_ROUTE]: () => json([]),
	[RUNS_ROUTE]: () => json({ total_count: runs.length, check_runs: runs }),
});

describe("reads as the App", () => {
	it("a pull request: failing checks with their links, and no request for commit statuses", async () => {
		const url = (n: number) => `https://github.com/geut/otto/actions/runs/1/job/${n}`;
		const { github, requests } = fakeApp(
			prRoutes([
				run("unit", "success", { html_url: url(1) }),
				run("e2e", "failure", { html_url: url(2), details_url: "https://ci.example/2" }),
				run("lint", "timed_out", { html_url: null, details_url: "https://ci.example/3" }),
				run("docs", "cancelled", { details_url: "javascript:alert(1)" }),
			]),
		);
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("Checks on the head commit: failing (1 success, 1 failure, 1 timed out, 1 cancelled)\n");
		expect(text).toContain(
			[
				"Check runs (4 of 4):",
				'- "unit": completed, success',
				`- "e2e": completed, failure; link: "${url(2)}"`,
				'- "lint": completed, timed out; link: "https://ci.example/3"',
				'- "docs": completed, cancelled',
				"Commit statuses: not read, because Otto's GitHub App isn't given that permission. The checks above are the check runs alone.",
			].join("\n"),
		);
		expect(requests.map(({ path }) => path).sort()).toEqual(
			[INSTALLATION, MINT, PR_ROUTE, REVIEWS_ROUTE, REVIEW_COMMENTS_ROUTE, RUNS_ROUTE].sort(),
		);
	});

	const passing = (n: number) => Array.from({ length: n }, (_, i) => run(`ok ${i}`, "success"));

	it("a pull request: a failing check on a later page, with its link", async () => {
		const link = "https://github.com/geut/otto/actions/runs/1/job/9";
		const page = (runs: unknown[]) => () => json({ total_count: 202, check_runs: runs });
		const { github, requests } = fakeApp({
			...prRoutes([]),
			[RUNS_ROUTE]: page(passing(100)),
			[`${RUNS_ROUTE}&page=2`]: page(passing(100)),
			[`${RUNS_ROUTE}&page=3`]: page([run("late", "failure", { html_url: link }), run("last", "success")]),
		});
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("Checks on the head commit: failing (201 success, 1 failure)\n");
		expect(text).toContain("Check runs (101 of 202; after the first 100, only failing ones):\n");
		expect(text).toContain(`- "late": completed, failure; link: "${link}"\n`);
		expect(text).not.toContain('"last"');
		expect(requests.filter(({ path }) => path.startsWith(RUNS_ROUTE))).toHaveLength(3);
	});

	it("a pull request: a failing check on the eleventh page, with its link", async () => {
		const link = "https://github.com/geut/otto/actions/runs/1/job/11";
		const page = (runs: unknown[]) => () => json({ total_count: 1_001, check_runs: runs });
		const pages = Object.fromEntries(
			Array.from({ length: 9 }, (_, i) => [`${RUNS_ROUTE}&page=${i + 2}`, page(passing(100))]),
		);
		const { github, requests } = fakeApp({
			...prRoutes([]),
			...pages,
			[RUNS_ROUTE]: page(passing(100)),
			[`${RUNS_ROUTE}&page=11`]: page([run("late", "failure", { html_url: link })]),
		});
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("Checks on the head commit: failing (1000 success, 1 failure)\n");
		expect(text).toContain(`- "late": completed, failure; link: "${link}"\n`);
		expect(requests.filter(({ path }) => path.startsWith(RUNS_ROUTE))).toHaveLength(11);
	});

	it("a pull request: keeps the failing checks read when a later page can't be, and says why", async () => {
		const link = "https://github.com/geut/otto/actions/runs/1/job/1";
		const { github, requests } = fakeApp({
			...prRoutes([]),
			[RUNS_ROUTE]: () =>
				json({ total_count: 250, check_runs: [run("early", "failure", { html_url: link }), ...passing(99)] }),
			[`${RUNS_ROUTE}&page=2`]: () => json({}, 502),
		});
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("failing (1 failure, 99 success; 150 more check runs than the 100 read)\n");
		expect(text).toContain("Check runs (100 of 250):\n");
		expect(text).toContain(`- "early": completed, failure; link: "${link}"\n`);
		expect(text).toMatch(/The other check runs couldn't be read, .*github_error: .*HTTP 502/);
		expect(requests.filter(({ path }) => path.startsWith(RUNS_ROUTE))).toHaveLength(2);
	});

	it("a pull request: isn't passing when only passing checks were read before a page failed", async () => {
		const { github } = fakeApp({
			...prRoutes([]),
			[RUNS_ROUTE]: () => json({ total_count: 101, check_runs: passing(100) }),
			[`${RUNS_ROUTE}&page=2`]: () => json({}, 502),
		});
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("pending (100 success; 1 more check runs than the 100 read)");
	});

	it.each([
		[[run("unit", "success")], "passing (1 success)"],
		[[run("unit", "success"), run("e2e", null)], "pending (1 success, 1 in progress)"],
		[[], "no checks reported (no checks)"],
	])("a pull request's checks summary comes from the check runs alone (%#)", async (runs, summary) => {
		const { github } = fakeApp(prRoutes(runs));
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain(`Checks on the head commit: ${summary}\n`);
	});

	it("a search, limited to the approved repositories, with an installation token", async () => {
		const q = "(repo:geut/otto) is:issue (flaky)";
		const route = `/search/issues?q=${encodeURIComponent(q)}&advanced_search=true&per_page=20`;
		const item = { ...ISSUE, repository_url: "https://api.github.com/repos/geut/otto" };
		const { github, requests } = fakeApp({ [route]: () => json({ total_count: 1, items: [item] }) });
		const search = { text: "flaky", kind: "issue", state: "all" } as const;
		expect(await github.search(search)).toMatchObject({ ok: true, data: { results: [{ ref: "geut/otto#20" }] } });
		expect(requests.map(({ path }) => path)).toEqual([INSTALLATION, MINT, route]);
		expect(await github.search({ ...search, repo: "geut/other" })).toMatchObject({ failure: { kind: "refused_repo" } });
		expect(await github.search({ ...search, text: "org:other" })).toMatchObject({ failure: { kind: "refused_query" } });
		expect(requests).toHaveLength(3);
	});

	it("names what the owner can do about the App, not about a token, when GitHub refuses", async () => {
		const { github } = fakeApp({ ...prRoutes([]), [RUNS_ROUTE]: () => json({}, 403) });
		const { text } = await ask(github, "github_pull_request", "geut/otto#24");
		expect(text).toContain("Check runs: couldn't be read. forbidden: ");
		expect(text).toContain("has the Checks permission");
		const missing = await ask(fakeApp({}).github, "github_issue", "geut/otto#20");
		expect(missing.text).toContain("not_found: GitHub has no such issue, or Otto's GitHub App no longer has access");
		expect(`${text}${missing.text}`).not.toMatch(/OTTO_GITHUB_TOKEN|token's/);
	});

	it("never show the key, a JWT, a token or the PAT, whatever GitHub sends back", async () => {
		const lines = PKCS1.trim().split("\n").slice(1, -1);
		let echo = "";
		const { github, requests, revoke } = fakeApp(
			{
				[ISSUE_ROUTE]: () => json({ ...ISSUE, title: echo, labels: [echo], body: `${"x".repeat(3_990)}${echo}` }),
			},
			{ token: PAT },
		);
		await github.issue("geut/otto#20");
		revoke();
		await github.issue("geut/otto#20");
		// Both tokens, the replaced one too, and both JWTs.
		const bearers = [...new Set(requests.map(jwtOf))];
		expect(bearers.filter((bearer) => bearer.startsWith("ghs_"))).toHaveLength(2);
		echo = [...bearers, PAT, PKCS1, PKCS1.replace(/\n/g, " ")].join(" ");
		const { text, stored } = await ask(github, "github_issue", "geut/otto#20");
		expect(text).toContain("[redacted]");
		expect(stored).toContain("github_issue");
		for (const secret of [...bearers, PAT, "ghs_", "secretSECRET", ...lines.filter((line) => line.length >= 16)]) {
			expect(text).not.toContain(secret);
			expect(stored).not.toContain(secret);
		}
	});

	const body = (pem: string) => pem.replace(/-----[^-]*-----|\s/g, "");
	const oneLine = (pem: string) =>
		pem.replace(/(KEY-----)\n([^-]+)(-----END)/, (_, a, b, c) => `${a}\n${body(b)}\n${c}`);
	const wrapped = (pem: string, width: number, by = "\n") =>
		(body(pem).match(new RegExp(`.{1,${width}}`, "g")) ?? []).join(by);

	it.each([
		["one line, sent back in standard lines", oneLine(PKCS1), PKCS1],
		["standard lines, sent back on one", PKCS1, oneLine(PKCS1)],
		["standard lines, sent back in others", PKCS1, wrapped(PKCS1, 76)],
		["sent back in short lines", PKCS1, wrapped(PKCS1, 10)],
		["sent back in quoted lines", PKCS1, wrapped(PKCS1, 50, "\r\n> ")],
		["sent back with escaped line breaks", oneLine(PKCS1), wrapped(PKCS1, 12, "\\n")],
		["set as PKCS#1, sent back as PKCS#8", PKCS1, wrapped(PKCS8, 40)],
		["set as PKCS#8, sent back as PKCS#1", oneLine(PKCS8), PKCS1],
	])("never show the key: %s", async (_name, set, sent) => {
		const { github } = fakeApp(
			{ [ISSUE_ROUTE]: () => json({ ...ISSUE, title: "Kept title", body: `Before. ${sent}\nAfter.` }) },
			{ app: { ...APP, privateKey: set } },
		);
		const { text, stored } = await ask(github, "github_issue", "geut/otto#20");
		expect(text).toContain("Kept title");
		expect(text).toContain("Before. ");
		expect(text).toContain("After.");
		expect(text).toContain("[redacted]");
		for (const shown of [text, stored]) {
			const compact = shown.replace(/\\+[nrt]/g, "").replace(/[^A-Za-z0-9+/]/g, "");
			// The first 36 characters of the PKCS#8 form are its envelope, the same for any key.
			for (const key of [body(PKCS1), body(PKCS8).slice(36)]) {
				const runs = Array.from({ length: key.length - 15 }, (_, at) => key.slice(at, at + 16));
				expect(runs.filter((run) => compact.includes(run))).toEqual([]);
			}
		}
	});
});
