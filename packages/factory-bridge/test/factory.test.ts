import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.ts";
import { Factory, loadFactoryConfig } from "../src/factory.ts";
import {
	defaultAnswers,
	FACTORY_TOKEN,
	type FakeFactory,
	PATH_RUN_ID,
	PAUSED_KEY,
	PAUSED_REF,
	SESSION_FILE,
	startFakeFactory,
} from "./fake-factory.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0)) await run();
});

async function fakeFactory(options: Parameters<typeof startFakeFactory>[0] = {}): Promise<FakeFactory> {
	const factory = await startFakeFactory(options);
	cleanup.push(() => factory.stop());
	return factory;
}

const proxy = (fake: FakeFactory, token: string | null = fake.token) =>
	new Factory({ url: new URL(fake.url), token: token ?? undefined });

describe("the factory proxy", () => {
	it("reads the status as open tickets and running agents, through an allowlist", async () => {
		const fake = await fakeFactory();
		const result = await proxy(fake).read("status", {});
		expect(result).toEqual({
			ok: true,
			data: {
				tickets: [
					{
						key: "geut-otto-7-ab6b5d15",
						displayRef: "geut/otto#7",
						title: "Otto knows the factory's state",
						stage: "work",
						status: "active",
						statusReason: null,
						needsUser: false,
						progress: { done: 0, total: 5, current: "01/05 Bridge proxy" },
						updatedAt: "2026-12-13T11:00:00.000Z",
					},
				],
				more: false,
				agents: [
					{
						runId: "run-1",
						ticket: "geut-otto-7-ab6b5d15",
						stage: "work",
						task: "01-task-bridge-factory-proxy",
						model: "anthropic/claude-opus-5-5",
						startedAt: "2026-12-13T10:30:00.000Z",
					},
				],
			},
		});
		expect(JSON.stringify(result)).not.toMatch(/sessionFile|paneName|activity|"id"|\.jsonl|\/home\//);
	});

	it("never sends an agent's run ID that is a path, and still sends the agent", async () => {
		const fake = await fakeFactory();
		const agents = defaultAnswers()["/v1/agents"]?.body as { items: Array<Record<string, unknown>> };
		agents.items = [
			...agents.items.map((agent) => ({ ...agent, runId: PATH_RUN_ID })),
			...agents.items.map((agent) => ({ ...agent, runId: "../run-2" })),
		];
		fake.set("/v1/agents", { body: agents });
		const result = (await proxy(fake).read("status", {})) as { data: { agents: Array<Record<string, unknown>> } };
		const agent = {
			ticket: "geut-otto-7-ab6b5d15",
			stage: "work",
			task: "01-task-bridge-factory-proxy",
			model: "anthropic/claude-opus-5-5",
			startedAt: "2026-12-13T10:30:00.000Z",
		};
		expect(result.data.agents).toEqual([agent, agent]);
		expect(JSON.stringify(result)).not.toMatch(/\/home\/|\.\.\//);
	});

	it("never passes a structured path field, and passes free text as it is", async () => {
		const fake = await fakeFactory();
		const path = "/home/owner/factory/.factory/sessions/geut-otto-7/work-01.jsonl";
		const ticket = (id: string, displayRef: string) => ({
			createdAt: "2026-12-13T10:00:00.000Z",
			displayRef,
			execution: 1,
			finishedAt: null,
			id,
			key: "local-ticket-0123abcd",
			needsUser: true,
			progress: { current: { label: "02/05 edit src/config.ts", step: "work" }, done: 1, next: null, total: 5 },
			pullRequest: null,
			sourceRef: id,
			stage: "work",
			startedBy: null,
			status: "paused",
			statusReason: `crashed reading ${path}`,
			trackerWarnings: [],
			title: "Fix packages/core/src/link.ts",
			updatedAt: "2026-12-13T11:00:00.000Z",
		});
		fake.set("/v1/tickets?status=open", {
			body: {
				items: [
					ticket("json:/home/owner/tickets/a.json", "/home/owner/tickets/a.json"),
					ticket("github:geut/otto#7", "geut/otto#7"),
					ticket("json:x", "../../etc/passwd#1"),
					ticket("json:y", "owner/repo#7 and more"),
				],
				nextCursor: "c2",
			},
		});
		fake.set("/v1/agents", {
			body: {
				items: [
					{
						activity: `Reading ${path}`,
						model: "m",
						paneName: "work-01 /home/owner",
						runId: "run-1",
						sessionFile: path,
						stage: "work",
						startedAt: null,
						task: "01 edit ~/notes.md",
						ticket: "local-ticket-0123abcd",
					},
				],
			},
		});
		const result = await proxy(fake).read("status", {});
		expect(result.ok).toBe(true);
		const data = (result as { data: { tickets: Array<Record<string, unknown>>; agents: unknown[]; more: boolean } })
			.data;
		expect(data.more).toBe(true);
		expect(data.tickets.map((t) => t.displayRef)).toEqual([undefined, "geut/otto#7", undefined, undefined]);
		for (const t of data.tickets) {
			expect(Object.keys(t).sort()).toEqual(
				[
					...(t.displayRef ? ["displayRef"] : []),
					"key",
					"needsUser",
					"progress",
					"stage",
					"status",
					"statusReason",
					"title",
					"updatedAt",
				].sort(),
			);
			// Free text crosses as the factory's own, unscrubbed.
			expect(t).toMatchObject({
				title: "Fix packages/core/src/link.ts",
				statusReason: `crashed reading ${path}`,
				progress: { done: 1, total: 5, current: "02/05 edit src/config.ts" },
			});
		}
		expect(data.agents).toEqual([
			{
				runId: "run-1",
				ticket: "local-ticket-0123abcd",
				stage: "work",
				task: "01 edit ~/notes.md",
				model: "m",
				startedAt: null,
			},
		]);
		const text = JSON.stringify(result);
		expect(text).not.toMatch(/sessionFile|paneName|activity|"id"|json:|tickets\/a\.json|passwd|work-01 /);
	});

	it("sends only GETs to fixed routes, with the token as a bearer", async () => {
		const fake = await fakeFactory();
		await proxy(fake).read("status", undefined);
		await proxy(fake).me();
		expect(fake.requests.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
			"GET /v1/agents",
			"GET /v1/me",
			"GET /v1/tickets?status=open",
		]);
		for (const request of fake.requests) expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
	});

	it.each([
		["a read off the allowlist", "tickets", {}],
		["a path for a name", "../v1/agents", {}],
		["a parameter with path characters", "status", { key: "../../v1/me" }],
		["parameters that aren't an object", "status", ["x"]],
	])("refuses %s before the network", async (_what, name, params) => {
		const fake = await fakeFactory();
		const result = await proxy(fake).read(name, params);
		expect(result).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(fake.requests).toEqual([]);
	});

	it("refuses a read named like a route the factory has, or a read Otto may ask later", async () => {
		const fake = await fakeFactory();
		for (const name of ["tickets", "agents", "agent_log", "/v1/me", ""]) {
			expect(await proxy(fake).read(name, {})).toMatchObject({ ok: false, failure: { kind: "refused" } });
		}
		expect(fake.requests).toEqual([]);
	});

	it("refuses every read when no token is configured, and says how to make one", async () => {
		const fake = await fakeFactory();
		const result = await proxy(fake, null).read("status", {});
		expect(result).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(JSON.stringify(result)).toContain("factory token create otto --scope read");
		expect(fake.requests).toEqual([]);
	});

	it("is factory_unreachable when the factory is down", async () => {
		const fake = await fakeFactory();
		await fake.stop();
		expect(await proxy(fake).read("status", {})).toEqual({
			ok: false,
			failure: { kind: "factory_unreachable", detail: "can't connect to the factory" },
		});
	});

	it("is factory_unreachable when the factory doesn't answer in time", async () => {
		const silent = createServer(() => {});
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
		cleanup.push(() => {
			silent.closeAllConnections();
			silent.close();
		});
		const { port } = silent.address() as { port: number };
		const factory = new Factory({ url: new URL(`http://127.0.0.1:${port}`), token: FACTORY_TOKEN, timeoutMs: 100 });
		expect(await factory.read("status", {})).toMatchObject({ ok: false, failure: { kind: "factory_unreachable" } });
	});

	it("is factory_error with the problem's type and status, and nothing else of the answer", async () => {
		const fake = await fakeFactory();
		fake.set("/v1/agents", {
			status: 403,
			headers: { "x-echo": FACTORY_TOKEN, "content-type": "application/problem+json" },
			body: { type: "insufficient_scope", title: `token ${FACTORY_TOKEN}`, status: 403, detail: FACTORY_TOKEN },
		});
		const result = await proxy(fake).read("status", {});
		expect(result).toEqual({ ok: false, failure: { kind: "factory_error", type: "insufficient_scope", status: 403 } });
	});

	it("is factory_error unauthorized with a token the factory doesn't know", async () => {
		const fake = await fakeFactory();
		expect(await proxy(fake, "fct_some-other-token-000000").read("status", {})).toEqual({
			ok: false,
			failure: { kind: "factory_error", type: "unauthorized", status: 401 },
		});
	});

	it("follows no redirect, so the token goes nowhere else", async () => {
		const elsewhere = await fakeFactory();
		const fake = await fakeFactory();
		fake.set("/v1/agents", { status: 302, headers: { location: `${elsewhere.url}/v1/agents` } });
		const result = await proxy(fake).read("status", {});
		expect(result).toMatchObject({ ok: false, failure: { kind: "factory_error", status: 302 } });
		expect(elsewhere.requests).toEqual([]);
	});

	it("is factory_error when the answer isn't what the route returns", async () => {
		const fake = await fakeFactory();
		fake.set("/v1/agents", { body: { nope: true } });
		expect(await proxy(fake).read("status", {})).toEqual({
			ok: false,
			failure: { kind: "factory_error", type: "unexpected_response", status: 200 },
		});
	});

	it("sends a plaintext request straight to the loopback address, never through an environment proxy", async () => {
		const fake = await fakeFactory();
		const proxied: string[] = [];
		const proxyServer = createServer((request, response) => {
			proxied.push(`${request.method} ${request.url} ${JSON.stringify(request.headers)}`);
			response.writeHead(502).end();
		});
		await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
		cleanup.push(() => {
			proxyServer.closeAllConnections();
			proxyServer.close();
		});
		const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as { port: number }).port}`;
		// A child with Node's environment proxying on and nothing exempted: what the CLI would run under.
		const script = `
			import { Factory } from ${JSON.stringify(new URL("../src/factory.ts", import.meta.url).pathname)};
			const f = new Factory({ url: new URL(${JSON.stringify(fake.url)}), token: ${JSON.stringify(FACTORY_TOKEN)} });
			const r = await f.read("status", {});
			process.stdout.write(JSON.stringify(r.ok));
		`;
		const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
			env: {
				...process.env,
				NODE_USE_ENV_PROXY: "1",
				HTTP_PROXY: proxyUrl,
				http_proxy: proxyUrl,
				NO_PROXY: "",
				no_proxy: "",
			},
		});
		expect(stdout).toBe("true");
		expect(proxied).toEqual([]);
		expect(fake.requests.length).toBe(2);
	});

	it("tells which client the token reads as", async () => {
		const fake = await fakeFactory();
		expect(await proxy(fake).me()).toEqual({ ok: true, data: { name: "otto", scope: "read" } });
	});
});

describe("the ticket read", () => {
	const paused = {
		ticket: {
			key: PAUSED_KEY,
			displayRef: PAUSED_REF,
			title: "Show the factory on a dashboard",
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 1, total: 3, current: "02/03 Wire the dashboard" },
			updatedAt: "2026-12-13T09:30:00.000Z",
		},
		attention: [
			{ kind: "agent_question", status: "open", question: "Should the dashboard show costs in USD or in tokens?" },
			{ kind: "policy_limit", status: "resolved", question: "The run hit its cost limit." },
		],
		runs: [
			{
				stage: "work",
				task: "00-task-plan",
				status: "terminal",
				outcomeKind: "planned",
				round: 1,
				startedAt: "2026-12-13T08:00:00.000Z",
				endedAt: "2026-12-13T08:05:00.000Z",
			},
			{
				id: "run-9a",
				stage: "work",
				task: "01-task-api",
				status: "terminal",
				outcomeKind: "ready_for_review",
				round: 1,
				startedAt: "2026-12-13T08:00:00.000Z",
				endedAt: "2026-12-13T08:40:00.000Z",
			},
			{
				id: "run-9b",
				stage: "work",
				task: "02-task-dashboard",
				status: "terminal",
				outcomeKind: "waiting_for_user",
				round: 1,
				startedAt: "2026-12-13T08:00:00.000Z",
				endedAt: null,
			},
		],
		moreRuns: false,
		newerRuns: false,
	};
	const routes = (fake: FakeFactory) => fake.requests.map(({ method, path }) => `${method} ${path}`).sort();

	it("reads a ticket by key: its status, reason, attention and runs, through an allowlist", async () => {
		const fake = await fakeFactory();
		const result = await proxy(fake).read("ticket", { ticket: PAUSED_KEY });
		expect(result).toEqual({ ok: true, data: paused });
		expect(JSON.stringify(result)).not.toMatch(
			/sessionFile|activity|outcome"|"id":"github|\.jsonl|\/home\/|replies|runId/,
		);
		expect(JSON.stringify(result)).not.toContain(SESSION_FILE);
		expect(JSON.stringify(result)).not.toContain(PATH_RUN_ID);
		expect(routes(fake)).toEqual([`GET /v1/tickets/${PAUSED_KEY}`, `GET /v1/tickets/${PAUSED_KEY}/runs?limit=200`]);
		for (const request of fake.requests) expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
	});

	it("resolves a ref to its key first, URL-encoded", async () => {
		const fake = await fakeFactory();
		expect(await proxy(fake).read("ticket", { ticket: PAUSED_REF })).toEqual({ ok: true, data: paused });
		expect(routes(fake)).toEqual([
			`GET /v1/tickets/${PAUSED_KEY}`,
			`GET /v1/tickets/${PAUSED_KEY}/runs?limit=200`,
			"GET /v1/tickets?ref=geut%2Fotto%239&status=all",
		]);
	});

	it("is ticket_not_found for a key or a ref the factory doesn't know", async () => {
		const fake = await fakeFactory();
		const notFound = { ok: false, failure: { kind: "factory_error", type: "ticket_not_found", status: 404 } };
		expect(await proxy(fake).read("ticket", { ticket: "nope-0123abcd" })).toEqual(notFound);
		expect(await proxy(fake).read("ticket", { ticket: "geut/otto#404" })).toEqual(notFound);
	});

	it("gives the latest ten runs, and says there are more", async () => {
		const fake = await fakeFactory();
		const run = (n: number) => ({
			id: `run-${n}`,
			stage: "work",
			task: null,
			status: "terminal",
			outcomeKind: "finished",
			round: 1,
			startedAt: null,
			endedAt: null,
			sessionFile: SESSION_FILE,
		});
		fake.set(`/v1/tickets/${PAUSED_KEY}/runs?limit=200`, {
			body: { items: [1, 2, 3, 4, 5, 6, 7].map(run), nextCursor: "next" },
		});
		fake.set(`/v1/tickets/${PAUSED_KEY}/runs?limit=200&cursor=next`, {
			body: { items: [8, 9, 10, 11, 12].map(run), nextCursor: null },
		});
		const result = (await proxy(fake).read("ticket", { ticket: PAUSED_KEY })) as {
			data: { runs: Array<{ id: string }>; moreRuns: boolean };
		};
		expect(result.data.runs.map(({ id }) => id)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `run-${n}`));
		expect(result.data.moreRuns).toBe(true);
	});

	it("stops at five pages of runs, and says newer runs weren't read instead of calling these the latest", async () => {
		const fake = await fakeFactory();
		const route = `/v1/tickets/${PAUSED_KEY}/runs?limit=200`;
		const run = (n: number) => ({
			id: `run-${n}`,
			stage: "work",
			task: null,
			status: "terminal",
			outcomeKind: "finished",
			round: 1,
			startedAt: null,
			endedAt: null,
		});
		for (let page = 1; page <= 6; page++) {
			fake.set(page === 1 ? route : `${route}&cursor=p${page}`, {
				body: { items: [run(page)], nextCursor: `p${page + 1}` },
			});
		}
		const result = (await proxy(fake).read("ticket", { ticket: PAUSED_KEY })) as {
			data: { runs: Array<{ id: string }>; moreRuns: boolean; newerRuns: boolean };
		};
		expect(result.data.runs.map(({ id }) => id)).toEqual(["run-1", "run-2", "run-3", "run-4", "run-5"]);
		expect(result.data).toMatchObject({ moreRuns: false, newerRuns: true });
		expect(fake.requests.filter(({ path }) => path.includes("/runs"))).toHaveLength(5);
	});

	it("never puts the token in a request URL, even when the factory's cursor holds it", async () => {
		const fake = await fakeFactory();
		const route = `/v1/tickets/${PAUSED_KEY}/runs?limit=200`;
		const page = defaultAnswers()[route]?.body as Record<string, unknown>;
		for (const cursor of [FACTORY_TOKEN, `x${encodeURIComponent(encodeURIComponent(FACTORY_TOKEN))}`]) {
			fake.requests.length = 0;
			fake.set(route, { body: { ...page, nextCursor: cursor } });
			expect(await proxy(fake).read("ticket", { ticket: PAUSED_KEY })).toEqual({
				ok: false,
				failure: { kind: "factory_error", type: "unexpected_response", status: 200 },
			});
			expect(fake.requests.map(({ path }) => path).sort()).toEqual([`/v1/tickets/${PAUSED_KEY}`, route]);
			for (const request of fake.requests) expect(decodeURIComponent(request.path)).not.toContain(FACTORY_TOKEN);
		}
	});

	it("reads a key whose cut slug ends in a hyphen, by key and by ref", async () => {
		const fake = await fakeFactory();
		// The factory cuts the slug at 48 characters: here at a hyphen, so two come before the hash.
		const slug = "geut-otto-12-show-the-factory-s-state-on-a-dash-";
		expect(slug).toHaveLength(48);
		const key = `${slug}-0badc0de`;
		const ref = "geut/otto#12";
		const answers = defaultAnswers();
		const detail = answers[`/v1/tickets/${PAUSED_KEY}`]?.body as Record<string, unknown>;
		const runs = answers[`/v1/tickets/${PAUSED_KEY}/runs?limit=200`]?.body;
		fake.set(`/v1/tickets/${key}`, { body: { ...detail, key, displayRef: ref } });
		fake.set(`/v1/tickets/${key}/runs?limit=200`, { body: runs });
		fake.set(`/v1/tickets?${new URLSearchParams({ ref, status: "all" })}`, {
			body: { items: [{ ...detail, key, displayRef: ref }], nextCursor: null },
		});
		const expected = { ok: true, data: { ...paused, ticket: { ...paused.ticket, key, displayRef: ref } } };
		expect(await proxy(fake).read("ticket", { ticket: key })).toEqual(expected);
		expect(await proxy(fake).read("ticket", { ticket: ref })).toEqual(expected);
		expect(routes(fake).filter((route) => route.includes("--0badc0de"))).toHaveLength(4);
	});

	it("never sends a run ID that is a path, and still sends the run", async () => {
		const fake = await fakeFactory();
		const route = `/v1/tickets/${PAUSED_KEY}/runs?limit=200`;
		const page = defaultAnswers()[route]?.body as { items: Array<Record<string, unknown>> };
		page.items = page.items.map((run, i) => ({
			...run,
			id: [PATH_RUN_ID, "/home/owner/factory/.factory/sessions/run-9a", "../run-9b"][i],
		}));
		fake.set(route, { body: page });
		const result = (await proxy(fake).read("ticket", { ticket: PAUSED_KEY })) as {
			data: { runs: Array<Record<string, unknown>> };
		};
		expect(result.data.runs).toEqual(paused.runs.map(({ id: _id, ...run }) => run));
		expect(JSON.stringify(result)).not.toMatch(/\/home\/|\.\.\//);
	});

	it("gives the whole read one deadline: a slow ref lookup and a slow detail fail in time", async () => {
		const fake = await fakeFactory();
		const answers = defaultAnswers();
		for (const route of [
			`/v1/tickets?${new URLSearchParams({ ref: PAUSED_REF, status: "all" })}`,
			`/v1/tickets/${PAUSED_KEY}`,
		]) {
			fake.set(route, { ...answers[route], delayMs: 300 });
		}
		const factory = new Factory({ url: new URL(fake.url), token: FACTORY_TOKEN, timeoutMs: 450 });
		const started = Date.now();
		// Each request alone is within 450 ms; the two in a row are not.
		expect(await factory.read("ticket", { ticket: PAUSED_REF })).toEqual({
			ok: false,
			failure: { kind: "factory_unreachable", detail: "the factory didn't answer in time" },
		});
		expect(Date.now() - started).toBeLessThan(700);
	});

	it("gives the run pages the same deadline", async () => {
		const fake = await fakeFactory();
		const run = {
			id: "run-1",
			stage: "work",
			task: null,
			status: "terminal",
			outcomeKind: "finished",
			round: 1,
			startedAt: null,
			endedAt: null,
		};
		const route = `/v1/tickets/${PAUSED_KEY}/runs?limit=200`;
		fake.set(route, { body: { items: [run], nextCursor: "p2" }, delayMs: 250 });
		fake.set(`${route}&cursor=p2`, { body: { items: [run], nextCursor: "p3" }, delayMs: 250 });
		fake.set(`${route}&cursor=p3`, { body: { items: [run], nextCursor: null }, delayMs: 250 });
		const factory = new Factory({ url: new URL(fake.url), token: FACTORY_TOKEN, timeoutMs: 600 });
		const started = Date.now();
		expect(await factory.read("ticket", { ticket: PAUSED_KEY })).toMatchObject({
			ok: false,
			failure: { kind: "factory_unreachable" },
		});
		expect(Date.now() - started).toBeLessThan(800);
	});

	it.each([
		["a traversal", "../v1/me"],
		["a slash", "geut-otto-7/ab6b5d15"],
		["a query", "geut-otto-7-ab6b5d15?status=all"],
		["an encoded slash", "geut-otto-7%2Fab6b5d15"],
		["a ref with a traversal", "../otto#7"],
		["a ref with a query", "geut/otto#7?x=1"],
		["a ref with a path", "geut/otto/../me#7"],
		["no hash", "geut-otto-7"],
		["upper case", "GEUT-OTTO-7-AB6B5D15"],
		["a leading hyphen", "-otto-7-ab6b5d15"],
		["a dot", "geut.otto-7-ab6b5d15"],
		["nothing", ""],
	])("refuses a ticket with %s before the network", async (_what, ticket) => {
		const fake = await fakeFactory();
		expect(await proxy(fake).read("ticket", { ticket })).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(fake.requests).toEqual([]);
	});

	it.each([
		["no parameters", undefined],
		["another parameter", { ticket: PAUSED_KEY, execution: "1" }],
		["a number", { ticket: 7 }],
	])("refuses %s before the network", async (_what, params) => {
		const fake = await fakeFactory();
		expect(await proxy(fake).read("ticket", params)).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(fake.requests).toEqual([]);
	});

	it("never resolves a ref to a key that isn't one", async () => {
		const fake = await fakeFactory();
		fake.set(`/v1/tickets?${new URLSearchParams({ ref: "geut/otto#5", status: "all" })}`, {
			body: {
				items: [{ ...(await ticketSummary(fake)), displayRef: "geut/otto#5", key: "geut-otto-no-hash" }],
				nextCursor: null,
			},
		});
		expect(await proxy(fake).read("ticket", { ticket: "geut/otto#5" })).toMatchObject({
			ok: false,
			failure: { type: "ticket_not_found" },
		});
		expect(fake.requests).toHaveLength(2);
	});
});

/** The fake factory's paused ticket, as its ref lookup lists it. */
async function ticketSummary(fake: FakeFactory) {
	const response = await fetch(`${fake.url}/v1/tickets?${new URLSearchParams({ ref: PAUSED_REF, status: "all" })}`, {
		headers: { authorization: `Bearer ${fake.token}` },
	});
	return ((await response.json()) as { items: Array<Record<string, unknown>> }).items[0];
}

describe("the stats read", () => {
	const totals = { started: 11, handedOff: 4, mergeRate: 0.75, costUsd: 110.00177, neededAPerson: 5 };

	it("reads the factory's totals, and only those", async () => {
		const fake = await fakeFactory();
		expect(await proxy(fake).read("stats", {})).toEqual({ ok: true, data: totals });
		expect(fake.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /v1/stats/summary"]);
	});

	it("passes a window as full UTC times, URL-encoded", async () => {
		const fake = await fakeFactory();
		fake.set("/v1/stats/summary?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-15T12%3A30%3A00.000Z", {
			body: { ...totals, started: 2, tokens: 5 },
		});
		expect(await proxy(fake).read("stats", { from: "2026-12-01", to: "2026-12-15T12:30:00Z" })).toEqual({
			ok: true,
			data: { ...totals, started: 2 },
		});
	});

	it.each([
		["a date that isn't ISO", { from: "12/01/2026" }],
		["a day that doesn't exist", { from: "2026-02-30" }],
		["a query in a date", { from: "2026-12-01&to=x" }],
		["a local time", { to: "2026-12-01T10:00:00+02:00" }],
		["another parameter", { since: "2026-12-01" }],
	])("refuses %s before the network", async (_what, params) => {
		const fake = await fakeFactory();
		expect(await proxy(fake).read("stats", params)).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(fake.requests).toEqual([]);
	});
});

describe("the factory configuration", () => {
	const TOKEN = "fct_config-token-abcdef0123456789";
	const home = () => mkdtempSync(join(tmpdir(), "otto-config-"));
	const tokenFile = (dir: string, mode: number, content = `${TOKEN}\n`) => {
		const file = join(dir, "factory-token");
		writeFileSync(file, content);
		chmodSync(file, mode);
		return file;
	};
	/** The error loading throws, and the tokens it reported first. */
	const failure = (env: Record<string, string>, dir: string) => {
		const seen: string[] = [];
		try {
			loadFactoryConfig(env, dir, (token) => seen.push(token));
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			return { message: error.message, seen };
		}
		throw new Error("expected a ConfigError");
	};

	it("defaults to the local factory, with no token", () => {
		expect(loadFactoryConfig({}, home())).toEqual({ url: new URL("http://127.0.0.1:7731"), token: undefined });
	});

	it("takes the URL and token from the environment, over the token file", () => {
		const dir = home();
		tokenFile(dir, 0o600, "fct_file-token-abcdef0123456789\n");
		const config = loadFactoryConfig(
			{ OTTO_FACTORY_URL: "https://factory.test:8443/", OTTO_FACTORY_TOKEN: TOKEN },
			dir,
		);
		expect(config).toEqual({ url: new URL("https://factory.test:8443"), token: TOKEN });
	});

	it("keeps apart from the Access credentials file, and takes no factory root", () => {
		const dir = home();
		writeFileSync(join(dir, "credentials.json"), JSON.stringify({ factoryToken: TOKEN }), { mode: 0o600 });
		expect(loadFactoryConfig({ OTTO_FACTORY_ROOT: "/srv/f" }, dir)).toEqual({
			url: new URL("http://127.0.0.1:7731"),
			token: undefined,
		});
	});

	it("takes the token from a private file in the Otto home", () => {
		const dir = home();
		tokenFile(dir, 0o600);
		expect(loadFactoryConfig({}, dir).token).toBe(TOKEN);
	});

	it("rejects a token file others can read, without showing the token", () => {
		const dir = home();
		tokenFile(dir, 0o644);
		const { message, seen } = failure({}, dir);
		expect(message).toMatch(/can be read by others.*chmod 600/);
		expect(message).not.toContain(TOKEN);
		// Rejected before it is read: the token was never in this process.
		expect(seen).toEqual([]);
	});

	it("rejects an unsafe token file before reading it, whatever its size", () => {
		const dir = home();
		// Larger than Node will read into one string: a read before the check would fail otherwise.
		const file = tokenFile(dir, 0o600, "");
		execFileSync("truncate", ["-s", String(2 ** 31 + 1), file]);
		chmodSync(file, 0o644);
		const { message, seen } = failure({}, dir);
		expect(message).toMatch(/can be read by others/);
		expect(seen).toEqual([]);
		chmodSync(file, 0o600);
		const big = failure({}, dir);
		expect(big.message).toMatch(/too large/);
		expect(big.seen).toEqual([]);
	});

	it("reads at most a token's worth of a file that grew past it", () => {
		const dir = home();
		tokenFile(dir, 0o600, `${TOKEN}\n${"x".repeat(100)}`);
		expect(failure({}, dir).message).toMatch(/doesn't hold a factory token/);
		tokenFile(dir, 0o600, "x".repeat(2_000));
		expect(failure({}, dir).message).toMatch(/too large/);
	});

	it("rejects a FIFO token file at once, without waiting for a writer", () => {
		const dir = home();
		execFileSync("mkfifo", [join(dir, "factory-token")]);
		const started = Date.now();
		expect(failure({}, dir).message).toMatch(/isn't a regular file/);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("names the token file without printing OTTO_HOME", () => {
		const dir = home();
		tokenFile(dir, 0o644);
		expect(failure({}, dir).message).not.toContain(dir);
	});

	it("rejects a token file that is a symlink", () => {
		const dir = home();
		const real = tokenFile(home(), 0o600);
		symlinkSync(real, join(dir, "factory-token"));
		expect(failure({}, dir).message).toMatch(/symlink/);
	});

	it.each([
		["not a URL", "not a url"],
		["another scheme", "ftp://factory.test"],
		["a path", "http://127.0.0.1:7731/v1"],
		["a query", "http://127.0.0.1:7731/?x=1"],
		["credentials", "http://user:pw@127.0.0.1:7731"],
		["plain http off loopback", "http://factory.test:7731"],
		["plain http to a name, even localhost", "http://localhost:7731"],
	])("rejects a factory URL with %s, without echoing it", (_what, url) => {
		const { message } = failure({ OTTO_FACTORY_URL: url }, home());
		expect(message).toMatch(/^OTTO_FACTORY_URL/);
		expect(message).not.toContain(url);
	});

	it.each([
		["from the environment", true],
		["from the file", false],
	])("rejects a factory URL holding the token %s, without echoing either", (_from, fromEnv) => {
		const dir = home();
		if (!fromEnv) tokenFile(dir, 0o600);
		const env = {
			OTTO_FACTORY_URL: `http://127.0.0.1:7731/?token=${TOKEN}`,
			...(fromEnv ? { OTTO_FACTORY_TOKEN: TOKEN } : {}),
		};
		const { message, seen } = failure(env, dir);
		expect(message).toMatch(/contains the factory token/);
		expect(message).not.toContain(TOKEN);
		expect(seen).toContain(TOKEN);
	});

	it("rejects a token that isn't one, without echoing it", () => {
		const bad = "has spaces in it, so it can't be one";
		const { message } = failure({ OTTO_FACTORY_TOKEN: bad }, home());
		expect(message).toMatch(/OTTO_FACTORY_TOKEN isn't a factory token/);
		expect(message).not.toContain(bad);
	});
});
