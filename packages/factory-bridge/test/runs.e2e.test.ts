// End to end for the bridge's runs: the real `otto link` CLI, dialled by a fake Otto that sends `run` messages, acting on
// a fake factory API. Checks what the factory records (route, body, token, idempotency key, actor), that a command runs
// in the directory `otto link` started in, and that a restart keeps the journal: a kept result comes back, nothing runs
// twice. The token shows in no frame and no log line.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FACTORY_TOKEN, type FakeFactory, PAUSED_KEY, PAUSED_REF, startFakeFactory } from "./fake-factory.ts";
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

async function setUp(options: { scope?: "read" | "act" } = {}) {
	const ottoServer: FakeOtto = await startFakeOtto();
	const factory: FakeFactory = await startFakeFactory(options.scope ? { scope: options.scope } : {});
	const home = mkdtempSync(join(tmpdir(), "otto-"));
	const project = realpathSync(mkdtempSync(join(tmpdir(), "otto-project-")));
	cleanup.push(
		() => ottoServer.stop(),
		() => factory.stop(),
		() => rmSync(home, { recursive: true, force: true }),
		() => rmSync(project, { recursive: true, force: true }),
	);
	const env = {
		OTTO_HOME: home,
		OTTO_URL: ottoServer.url,
		OTTO_FACTORY_URL: factory.url,
		OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
	};
	let output = "";
	/** Start `otto link` in the project directory, and wait until Otto welcomed it. */
	const startLink = async () => {
		const linked = ottoServer.received.filter((frame) => frame.includes('"hello"')).length;
		const child = spawn(process.execPath, [cli, "link"], { env: cleanEnv(env), cwd: project });
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
			if (child.exitCode === null && child.signalCode === null) {
				(child as ChildProcess).kill(signal);
				await exited;
			}
		};
		cleanup.push(() => stop());
		await vi.waitFor(
			() => expect(ottoServer.received.filter((frame) => frame.includes('"hello"')).length).toBe(linked + 1),
			{ timeout: 10_000, interval: 25 },
		);
		// The welcome is answered before anything else Otto sends: `factory_reach` comes first after it.
		await vi.waitFor(() => expect(output).toContain("linked to Otto"), { timeout: 10_000, interval: 25 });
		return { stop };
	};
	const results = (requestId: string) =>
		ottoServer.received
			.map((frame) => JSON.parse(frame))
			.filter((message) => message.type === "result" && message.requestId === requestId)
			.map((message) => message.result);
	/** Send a `run` as Otto would, and wait for its `n`th result. */
	const run = async (requestId: string, action: string, params: unknown, n = 1) => {
		ottoServer.send({ type: "run", requestId, action, params, deadline: Date.now() + 60_000 });
		await vi.waitFor(() => expect(results(requestId).length).toBeGreaterThanOrEqual(n), {
			timeout: 15_000,
			interval: 25,
		});
		return results(requestId)[n - 1];
	};
	const noTokenAnywhere = () => {
		const shown = [ottoServer.received.join("\n"), output].join("\n");
		expect(decodeURIComponent(shown).toLowerCase()).not.toContain(FACTORY_TOKEN.toLowerCase());
	};
	return { ottoServer, factory, home, project, startLink, run, results, noTokenAnywhere, output: () => output };
}

describe("otto link runs Otto's requests", () => {
	it("replies to a ticket as client otto with the act token, the request ID as idempotency key, once", async () => {
		const { factory, startLink, run, noTokenAnywhere } = await setUp();
		await startLink();
		const result = await run("req-reply", "factory_reply", { ticket: PAUSED_REF, answer: "In USD." });
		expect(result).toEqual({
			ok: true,
			data: { message: "Answered the agent; the ticket goes on.", revision: 101, ticket: PAUSED_KEY },
		});
		const posts = factory.requests.filter((request) => request.method === "POST");
		expect(posts.map(({ path }) => path)).toEqual([`/v1/tickets/${PAUSED_KEY}/replies`]);
		expect(posts[0]?.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
		expect(posts[0]?.headers["idempotency-key"]).toBe("req-reply");
		expect(posts[0]?.headers["x-factory-on-behalf-of"]).toBe("owner");
		expect(factory.commands.map(({ kind, actor }) => ({ kind, actor }))).toEqual([
			{ kind: "reply", actor: { client: "otto", onBehalfOf: "owner" } },
		]);
		// Otto sends the run again: the kept result, and no second POST.
		expect(await run("req-reply", "factory_reply", { ticket: PAUSED_REF, answer: "In USD." }, 2)).toEqual(result);
		expect(factory.requests.filter((request) => request.method === "POST")).toHaveLength(1);

		expect(await run("req-retry", "factory_retry", { ticket: PAUSED_KEY })).toMatchObject({ ok: true });
		expect(await run("req-start", "factory_start", { ref: "geut/otto#7" })).toMatchObject({ ok: true });
		expect(factory.commands.map(({ kind, idempotencyKey }) => [kind, idempotencyKey])).toEqual([
			["reply", "req-reply"],
			["retry", "req-retry"],
			["start", "req-start"],
		]);
		noTokenAnywhere();
	});

	it("passes on a refusal and a read token's insufficient_scope as factory_error, and never shows the token", async () => {
		const { factory, startLink, run, noTokenAnywhere } = await setUp({ scope: "read" });
		await startLink();
		expect(await run("r1", "factory_retry", { ticket: PAUSED_KEY })).toEqual({
			ok: false,
			failure: { kind: "factory_error", type: "insufficient_scope", status: 403 },
		});
		factory.set("POST /v1/tickets", {
			status: 202,
			body: { message: `started with ${FACTORY_TOKEN}`, revision: 1, ticket: "k-00000000" },
		});
		expect(await run("r2", "factory_start", { ref: "geut/otto#7" })).toEqual({
			ok: true,
			data: { message: "started with [redacted]", revision: 1, ticket: "k-00000000" },
		});
		expect(await run("r3", "factory_reply", { ticket: "../admin", answer: "x" })).toMatchObject({
			ok: false,
			failure: { kind: "refused" },
		});
		noTokenAnywhere();
	});

	it("runs a command in the directory otto link started in, and keeps its result through a restart", async () => {
		const { project, home, startLink, run, results } = await setUp();
		const first = await startLink();
		const counter = join(project, "ran");
		const result = await run("cmd-1", "command", { command: `pwd; echo x >> ${counter}` });
		expect(result).toEqual({ ok: true, data: { exitCode: 0, output: `${project}\n` } });
		expect(JSON.parse(readFileSync(join(home, "journal.json"), "utf8")).runs["cmd-1"]).toMatchObject({
			status: "done",
		});

		await first.stop();
		await startLink();
		// Resent after the restart: the kept result comes back, and the command didn't run again.
		expect(await run("cmd-1", "command", { command: `pwd; echo x >> ${counter}` }, 2)).toEqual(result);
		expect(results("cmd-1")).toHaveLength(2);
		expect(readFileSync(counter, "utf8")).toBe("x\n");
	});

	it("reports a command cut off by a restart as interrupted, and doesn't run it again", async () => {
		const { project, startLink, run, ottoServer } = await setUp();
		const first = await startLink();
		const started = join(project, "started");
		const survived = join(project, "survived");
		const command = `echo x >> ${started}; sleep 1.5; touch ${survived}`;
		ottoServer.send({
			type: "run",
			requestId: "cmd-2",
			action: "command",
			params: { command },
			deadline: Date.now() + 60_000,
		});
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000, interval: 25 });
		// Killed outright: no chance to journal a result.
		await first.stop("SIGKILL");
		await startLink();
		expect(await run("cmd-2", "command", { command })).toEqual({
			ok: false,
			failure: { kind: "interrupted", detail: "the bridge stopped while the command ran" },
		});
		expect(readFileSync(started, "utf8")).toBe("x\n");
		// The command the killed bridge ran was stopped with it: it never got to finish.
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(existsSync(survived)).toBe(false);
	});

	it("stops a command and its children on cancel", async () => {
		const { project, startLink, run, ottoServer } = await setUp();
		await startLink();
		const marker = join(project, "child-survived");
		const started = join(project, "started");
		const command = `touch ${started}; (sleep 2; touch ${marker}) & sleep 30`;
		ottoServer.send({
			type: "run",
			requestId: "cmd-3",
			action: "command",
			params: { command },
			deadline: Date.now() + 60_000,
		});
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000, interval: 25 });
		ottoServer.send({ type: "cancel", requestId: "cmd-3" });
		expect(await run("cmd-3", "command", { command })).toEqual({
			ok: false,
			failure: { kind: "interrupted", detail: "Otto cancelled it" },
		});
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(existsSync(marker)).toBe(false);
	});
});
