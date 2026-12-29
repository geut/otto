// End to end for the bridge's factory reads: the real `otto link` CLI, dialled by a fake Otto endpoint that asks for
// reads over the link, reading a fake factory API. Checks what Otto gets back, what the factory receives, and that the
// token shows in no frame, upgrade, log line or `otto status`.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FACTORY_TOKEN, type FakeFactory, startFakeFactory } from "./fake-factory.ts";
import { type FakeOtto, startFakeOtto } from "./fake-otto.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0).reverse()) await run();
});

function cleanEnv(env: Record<string, string>): NodeJS.ProcessEnv {
	const base = { ...process.env };
	for (const name of Object.keys(base)) if (name.startsWith("OTTO_")) delete base[name];
	return { ...base, ...env };
}

async function setUp(options: { token?: boolean; protocol?: number } = {}) {
	const ottoServer: FakeOtto = await startFakeOtto(
		options.protocol === undefined ? {} : { protocol: options.protocol },
	);
	const factory: FakeFactory = await startFakeFactory();
	const home = mkdtempSync(join(tmpdir(), "otto-"));
	const env = {
		OTTO_HOME: home,
		OTTO_URL: ottoServer.url,
		OTTO_FACTORY_URL: factory.url,
		...(options.token === false ? {} : { OTTO_FACTORY_TOKEN: FACTORY_TOKEN }),
	};
	const child = spawn(process.execPath, [cli, "link"], { env: cleanEnv(env) });
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	cleanup.push(
		() => ottoServer.stop(),
		() => factory.stop(),
		() => rmSync(home, { recursive: true, force: true }),
		async () => {
			if (child.exitCode === null && child.signalCode === null) {
				(child as ChildProcess).kill("SIGTERM");
				await exited;
			}
		},
	);
	const until = options.protocol === undefined ? "linked to Otto" : "Otto refused the handshake";
	await vi.waitFor(() => expect(output).toContain(until), { timeout: 10_000, interval: 50 });

	// Each welcome brings Otto a Factory view, read by itself: let it pass, so what follows is only what Otto asks for.
	const linked = options.protocol === undefined && options.token !== false;
	if (linked) await vi.waitFor(() => expect(ottoServer.received.join("\n")).toContain('"type":"view"'));
	const welcomeReads = factory.reads.length;
	if (linked) {
		expect(factory.reads.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
			"GET /v1/agents",
			"GET /v1/agents",
			"GET /v1/tickets?status=open&limit=200",
			"GET /v1/tickets?status=open&limit=200",
		]);
	}
	/** The factory's reads since. */
	const reads = () => factory.reads.slice(welcomeReads);

	let next = 0;
	/** Ask the bridge for a read, as Otto would, and wait for its result. */
	const read = async (name: string, params?: unknown) => {
		const requestId = `r${++next}`;
		ottoServer.send({ type: "read", requestId, read: name, ...(params === undefined ? {} : { params }) });
		let found: { result: unknown } | undefined;
		await vi.waitFor(
			() => {
				found = ottoServer.received
					.map((frame) => JSON.parse(frame))
					.find((message) => message.type === "read_result" && message.requestId === requestId);
				expect(found).toBeDefined();
			},
			{ timeout: 10_000, interval: 25 },
		);
		return found?.result;
	};
	const status = async () =>
		(
			(await promisify(execFile)(process.execPath, [cli, "status"], { env: cleanEnv(env) }).catch(
				(error: { stdout: string }) => error,
			)) as { stdout: string }
		).stdout;
	const noTokenAnywhere = (also = "") => {
		const shown = [ottoServer.received.join("\n"), JSON.stringify(ottoServer.upgrades), output, also].join("\n");
		expect(decodeURIComponent(shown).toLowerCase()).not.toContain(FACTORY_TOKEN.toLowerCase());
	};
	return { ottoServer, factory, reads, read, status, noTokenAnywhere, output: () => output };
}

describe("otto link reads the factory for Otto", () => {
	it("answers the status read with open tickets and running agents, GETting fixed routes with its token", async () => {
		const { factory, reads, read, status, noTokenAnywhere } = await setUp();
		const result = await read("status");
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
		const report = await status();
		expect(report).toContain(`factory ${factory.url} as otto (scope act)`);

		expect(
			reads()
				.map(({ method, path }) => `${method} ${path}`)
				.sort(),
		).toEqual(["GET /v1/agents", "GET /v1/me", "GET /v1/tickets?status=open"]);
		for (const request of factory.requests) expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
		noTokenAnywhere(report);
	});

	it("never sends a structured path, and keeps the frame valid JSON when the answer holds the token", async () => {
		const { ottoServer, factory, read, noTokenAnywhere } = await setUp();
		const escaped = `%66${FACTORY_TOKEN.slice(1).replaceAll("-", "%2D")}`;
		factory.set("/v1/tickets?status=open", {
			body: {
				items: [
					{
						createdAt: "2026-12-13T10:00:00.000Z",
						displayRef: "/home/owner/tickets/local.json",
						execution: 1,
						finishedAt: null,
						id: "json:/home/owner/tickets/local.json",
						key: "local-0123abcd",
						needsUser: true,
						progress: { current: null, done: 0, next: null, total: 0 },
						pullRequest: null,
						sourceRef: "json:/home/owner/tickets/local.json",
						stage: "plan",
						startedBy: null,
						status: "paused",
						statusReason: `stopped at "https://evil.test/?t=${escaped}"`,
						title: "A local ticket",
						trackerWarnings: [],
						updatedAt: "2026-12-13T11:00:00.000Z",
					},
				],
				nextCursor: null,
			},
		});
		const result = (await read("status")) as { ok: true; data: { tickets: Array<Record<string, unknown>> } };
		expect(result.data.tickets).toEqual([
			{
				key: "local-0123abcd",
				title: "A local ticket",
				stage: "plan",
				status: "paused",
				statusReason: 'stopped at "[redacted]"',
				needsUser: true,
				progress: { done: 0, total: 0, current: null },
				updatedAt: "2026-12-13T11:00:00.000Z",
			},
		]);
		expect(ottoServer.received.join("\n")).not.toMatch(/sessionFile|paneName|activity|\/home\/owner|json:/);
		noTokenAnywhere();
	});

	it("refuses an unknown read and parameters on status before the network", async () => {
		const { reads, read, noTokenAnywhere } = await setUp();
		expect(await read("../v1/me")).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(await read("tickets")).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(await read("status", { ref: "../../v1/me" })).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(reads()).toEqual([]);
		noTokenAnywhere();
	});

	it("ignores a read before the v3 welcome, and drops and redials a protocol-3 Otto that refuses its hello", async () => {
		const { ottoServer, factory, output } = await setUp({ protocol: 3 });
		expect(output()).toContain("Otto refused a message: protocol 7; Otto speaks 3");
		expect(output()).not.toContain("linked to Otto");
		ottoServer.send({ type: "read", requestId: "r1", read: "status" });
		await vi.waitFor(() => expect(ottoServer.connections).toBeGreaterThan(1), { timeout: 10_000, interval: 50 });
		expect(ottoServer.received.join("\n")).not.toContain("read_result");
		expect(factory.reads).toEqual([]);
	});

	it("refuses every read without a token, and still serves says", async () => {
		const { factory, read, output } = await setUp({ token: false });
		expect(output()).toContain("factory token create otto --scope act");
		expect(await read("status")).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(factory.requests).toEqual([]);
	});

	it("is factory_error with only the problem's type and status, and factory_unreachable when it is down", async () => {
		const { factory, read, noTokenAnywhere } = await setUp();
		factory.set("/v1/agents", {
			status: 403,
			headers: { "content-type": "application/problem+json", "x-echo": FACTORY_TOKEN },
			body: { type: "insufficient_scope", title: `nope ${FACTORY_TOKEN}`, status: 403, detail: "a body" },
		});
		expect(await read("status")).toEqual({
			ok: false,
			failure: { kind: "factory_error", type: "insufficient_scope", status: 403 },
		});
		await factory.stop();
		expect(await read("status")).toMatchObject({ ok: false, failure: { kind: "factory_unreachable" } });
		noTokenAnywhere();
	});
});
