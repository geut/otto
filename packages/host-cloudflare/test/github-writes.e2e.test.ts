// End to end for Otto's GitHub writes: a real workerd under `wrangler dev` hosts Otto (scripted model, scripted Second
// opinion) with a GitHub App's settings, and a fake GitHub on loopback records what it is sent. Every line is said with
// the real `otto say`, with no `otto link` running.
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { type FakeGitHub, type GitHubRequest, startFakeGitHub } from "./fake-github.ts";
import { cli, config, freePort, root, start, wranglerBin } from "./processes.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const ISSUES = "/repos/geut/otto/issues";
const ISSUE = `${ISSUES}/20`;
const PR = `${ISSUES}/24`;
const link = (number: number) => `https://github.com/geut/otto/issues/${number}`;
const issue = (over: object = {}) => ({
	number: 20,
	title: "Old title",
	state: "open",
	state_reason: null,
	labels: [{ name: "bug" }],
	html_url: link(20),
	body: "Old body",
	...over,
});
type Sent = { title: string; body: string };
const lastBody = (requests: readonly GitHubRequest[], method: string) =>
	requests.findLast((request) => request.method === method && !request.path.startsWith("/app/"))?.body as Sent;

describe("Otto writes to GitHub as a GitHub App, through the gate, with no bridge linked", () => {
	const dirs: string[] = [];
	const replies: string[] = [];
	const bearers = new Set<string>();
	let host: ReturnType<typeof start>;
	let port: number;
	let state: string;
	let home: string;
	let github: FakeGitHub;

	const say = async (line: string) => {
		const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "say", line], {
			cwd: root,
			env: { ...process.env, OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` },
		});
		replies.push(stdout, stderr);
		return stdout;
	};
	/** The requests GitHub got since the last look, without those for a token. */
	const requested = () => {
		const requests = github.requests.splice(0);
		for (const { headers } of requests) bearers.add((headers.authorization ?? "").replace("Bearer ", ""));
		return requests.filter(({ path }) => !path.startsWith("/app/"));
	};
	const routes = () => requested().map(({ method, path }) => `${method} ${path}`);
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			secondOpinions: number;
			parked: Array<{ action: string; deadline: number }>;
			harnessNow: number;
		};
	/** The newest line of `/audit`, without its ID and time. */
	const audited = async () =>
		(await say("/audit"))
			.split("\n")
			.find((line) => /^a\d+: /.test(line))
			?.replace(/^a\d+: .*? UTC, /, "");

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		github = await startFakeGitHub({
			appId: "123456",
			installationId: "987654",
			publicKey,
			owner: "geut",
			repos: ["otto"],
			tokenLifeMs: 60 * 60 * 1000,
		});
		for (const name of ["bug", "ready"]) github.set(`/repos/geut/otto/labels/${name}`, { body: { name } });
		github.set(ISSUE, { body: issue() });
		github.set(ISSUES, { body: [] });
		github.set(`${ISSUE}/comments`, { body: [] });
		github.set(`POST ${ISSUES}`, (requests) => ({
			status: 201,
			body: issue({ number: 57, html_url: link(57), ...lastBody(requests, "POST"), labels: [{ name: "ready" }] }),
		}));
		for (const [route, number] of [
			[ISSUE, 20],
			[PR, 24],
		] as const) {
			github.set(`POST ${route}/comments`, { status: 201, body: { html_url: `${link(number)}#issuecomment-1` } });
		}
		const envFile = join(home, "github.env");
		writeFileSync(
			envFile,
			[
				`OTTO_GITHUB_API_URL="${github.url}"`,
				'OTTO_GITHUB_APP_ID="123456"',
				'OTTO_GITHUB_APP_INSTALLATION_ID="987654"',
				`OTTO_GITHUB_APP_PRIVATE_KEY="${PEM.trim()}"`,
				'OTTO_GITHUB_REPOS="geut/otto"\n',
			].join("\n"),
		);
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", state, "--env-file", envFile);
		host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		await host.until("Ready on");
	});

	beforeEach(() => {
		requested();
		onTestFailed(() => {
			process.stderr.write(`\n----- ${host.name} -----\n${host.output()}\n-----\n`);
		});
	});

	afterAll(async () => {
		host?.kill();
		await github?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("files an issue the Second opinion agrees with, and gives its ref and link", async () => {
		const before = (await debug()).secondOpinions;
		const reply = await say("file geut/otto [ready]: Flaky follower / It fails at night.");
		expect(reply).toContain(`Created geut/otto#57: "Flaky follower". url: ${link(57)}`);
		const requests = requested();
		expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
			"GET /repos/geut/otto/labels/ready",
			`POST ${ISSUES}`,
		]);
		expect(requests[1]?.body).toEqual({
			title: "Flaky follower",
			body: expect.stringMatching(/^It fails at night\.\n\n<!-- otto a\d+ [0-9a-f-]{36} -->$/),
			labels: ["ready"],
		});
		expect((await debug()).secondOpinions).toBe(before + 1);
		expect(await audited()).toBe("github_create_issue: Second opinion agreed; ran");
	});

	it("sends one it disagrees with to the owner, and makes it once on their go-ahead", async () => {
		const reply = await say("file geut/otto: Rewrite it / [disagree]");
		const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1] ?? "";
		expect(id, reply).not.toBe("");
		expect(reply).toContain("Otto's reason: The owner asked for it.");
		expect(reply).toContain("That goes too far.");
		expect(github.requests).toEqual([]);
		expect(await audited()).toContain(
			`github_create_issue: Second opinion disagreed; sent to the owner as Needs you ${id}`,
		);
		await say(`/answer ${id} 1`);
		await vi.waitFor(
			async () => expect(await audited()).toBe(`github_create_issue: owner said go ahead (Needs you ${id}); ran`),
			15_000,
		);
		expect(routes()).toEqual([`POST ${ISSUES}`]);
	});

	it("never makes one the owner dismissed, and asks GitHub for nothing", async () => {
		const line = "file geut/otto: Drop it / [disagree]";
		const id = /Needs you ([0-9a-f]{8})\b/.exec(await say(line))?.[1] ?? "";
		expect(await say(`/dismiss ${id}`)).toBe(`Dismissed Needs you ${id}. Nothing was answered or run.\n`);
		expect(await audited()).toContain(`sent to the owner as Needs you ${id}, dismissed by the owner, so it never ran`);
		expect(await say(line)).toContain("was dismissed by the owner without an answer");
		expect(await audited()).toBe(`github_create_issue: already dismissed by the owner (Needs you ${id}); not run`);
		expect(await say("/needs")).toBe("No Needs you is open.\n");
		expect(github.requests).toEqual([]);
	});

	it("makes one whose text is longer than the owner is shown whole, on their go-ahead", async () => {
		const body = `[disagree] ${'A long "quoted" line of text. '.repeat(34)}The end.`;
		const reply = await say(`file geut/otto: Long / ${body}`);
		const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1] ?? "";
		expect(id, reply).not.toBe("");
		expect(reply).not.toContain("The end.");
		await say(`/answer ${id} 1`);
		await vi.waitFor(
			async () => expect(await audited()).toBe(`github_create_issue: owner said go ahead (Needs you ${id}); ran`),
			// The scripted model writes the long call at its own pace.
			90_000,
		);
		const posts = requested();
		expect(posts).toHaveLength(1);
		expect(posts[0]?.body).toMatchObject({ body: expect.stringContaining(`${body}\n\n<!-- otto `) });
	});

	it("keeps the App's key in a line out of the Needs you and the audit log", async () => {
		const reply = await say(`file geut/otto: Key / [disagree] ${PEM}`);
		expect(reply).toMatch(/Needs you [0-9a-f]{8}\b/);
		expect(reply).toContain("[redacted]");
		// The last test looks for the key in all that was stored and said.
		expect(github.requests).toEqual([]);
	});

	it("updates an issue's title, body, state and labels", async () => {
		github.set(`PATCH ${ISSUE}`, (requests) => ({ body: issue(lastBody(requests, "PATCH")) }));
		github.set(`POST ${ISSUE}/labels`, { body: [{ name: "bug" }, { name: "ready" }] });
		github.set(`DELETE ${ISSUE}/labels/bug`, { body: [{ name: "ready" }] });
		const changes = { title: "New", body: "Text", state: "closed", add_labels: ["ready"], remove_labels: ["bug"] };
		expect(await say(`update geut/otto#20: ${JSON.stringify(changes)}`)).toContain(
			'Updated geut/otto#20: title, body, state (closed); added "ready"; removed "bug".',
		);
		const writes = requested().filter(({ method }) => method !== "GET");
		expect(writes.map(({ method, path, body }) => [`${method} ${path}`, body])).toEqual([
			[`PATCH ${ISSUE}`, { title: "New", body: "Text", state: "closed" }],
			[`POST ${ISSUE}/labels`, { labels: ["ready"] }],
			[`DELETE ${ISSUE}/labels/bug`, undefined],
		]);
	});

	it("refuses a label that doesn't exist, and writes nothing", async () => {
		const reply = await say(`update geut/otto#20: ${JSON.stringify({ title: "New", add_labels: ["nope"] })}`);
		expect(reply).toContain('no_such_label: geut/otto has no label "nope"');
		expect(requested().filter(({ method }) => method !== "GET")).toEqual([]);
		expect(await audited()).toMatch(/^github_update_issue: Second opinion agreed; .*refused/);
	});

	it("comments on an issue and on a pull request", async () => {
		expect(await say("comment on geut/otto#20: On it.")).toContain(`url: ${link(20)}#issuecomment-1`);
		expect(await say("comment on geut/otto#24: Looks good.")).toContain(`url: ${link(24)}#issuecomment-1`);
		expect(routes()).toEqual([`POST ${ISSUE}/comments`, `POST ${PR}/comments`]);
	});

	it("names the missing permission on a 403, and says nothing was posted", async () => {
		github.next(`POST ${PR}/comments`, {
			status: 403,
			body: { message: "Resource not accessible by integration" },
			headers: { "x-accepted-github-permissions": "pull_requests=write" },
		});
		const reply = await say("comment on geut/otto#24: May I?");
		expect(reply).toMatch(/forbidden: .*it takes the permission Pull requests write\./);
		expect(reply).toContain("Nothing was written on GitHub.");
		expect(routes()).toEqual([`POST ${PR}/comments`]);
	});

	it("after a 502 that landed, finds the issue instead of sending it again", async () => {
		github.next(`POST ${ISSUES}`, { status: 502 });
		github.set(ISSUES, (requests) => ({
			body: [issue({ number: 58, html_url: link(58), ...lastBody(requests, "POST") })],
		}));
		expect(await say("file geut/otto: Landed / It did.")).toContain(`Created geut/otto#58: "Landed". url: ${link(58)}`);
		expect(routes()).toEqual([`POST ${ISSUES}`, `GET ${ISSUES}?state=all&sort=created&direction=desc&per_page=30`]);
	});

	it("after no answer, says a comment's outcome is unknown and where to check, and doesn't send it again", async () => {
		github.next(`POST ${ISSUE}/comments`, { hang: true });
		const reply = await say("comment on geut/otto#20: Anyone there?");
		expect(reply).toContain("unknown: Otto sent it once. GitHub didn't answer in time");
		expect(reply).toContain(`Check ${link(20)}.`);
		expect(reply).not.toContain("Commented on");
		const [post, look, ...more] = routes();
		expect(post).toBe(`POST ${ISSUE}/comments`);
		expect(look).toMatch(`GET ${ISSUE}/comments?since=`);
		expect(more).toEqual([]);
		expect(await audited()).toMatch(/^github_comment: Second opinion agreed; .*unknown/);
	});

	it("refuses a repository that isn't approved, and sends GitHub nothing", async () => {
		expect(await say("file geut/other: A / B")).toMatch(/refused_repo: .*geut\/otto\./);
		expect(await say("comment on other/otto#1: Hi")).toContain("refused_repo: ");
		expect(github.requests).toEqual([]);
	});

	it("starts a ticket from the new issue through the gated factory_start", async () => {
		const before = await debug();
		// With no bridge linked the call parks, and the line gets its answer at the deadline.
		const said = say("start geut/otto#57");
		await vi.waitFor(
			async () => expect((await debug()).parked.map(({ action }) => action)).toEqual(["factory_start"]),
			15_000,
		);
		expect((await debug()).secondOpinions).toBe(before.secondOpinions + 1);
		const { parked, harnessNow } = await debug();
		await fetch(`http://127.0.0.1:${port}/debug/harness-clock?ms=${(parked[0]?.deadline ?? 0) - harnessNow + 1_000}`);
		expect(await said).toContain("factory_start failed: deadline: no factory bridge was linked");
		expect(await audited()).toBe("factory_start: Second opinion agreed; not run");
	});

	it("showed the key, a JWT or a token nowhere: not in a reply, what Otto stored, or the Worker's output", async () => {
		requested();
		expect(github.tokens.length).toBeGreaterThan(0);
		// The object's SQLite holds the Conversation, the Needs you and the audit records.
		const { stdout: found } = await promisify(execFile)("grep", ["-rlaF", "It fails at night.", state]);
		expect(found).not.toBe("");
		const shown = [...replies, host.output()].join("\n");
		const keyLines = PEM.trim().split("\n").slice(1, -1);
		for (const secret of [...bearers, ...github.tokens, ...keyLines.filter((line) => line.length === 64)]) {
			expect(shown).not.toContain(secret);
			// `grep` exits 1 when it finds nothing.
			await expect(promisify(execFile)("grep", ["-rlaF", "-e", secret, state])).rejects.toMatchObject({ code: 1 });
		}
	});
});
