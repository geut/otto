// The real `otto` CLI as a child process, against a fake Otto and a fake factory: its token edges.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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

/** A fresh, short Otto home (the Unix socket lives in it). */
function newHome(): string {
	const home = mkdtempSync(join(tmpdir(), "otto-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

function writeTokenFile(home: string, mode: number, token = FACTORY_TOKEN): void {
	const file = join(home, "factory-token");
	writeFileSync(file, `${token}\n`);
	chmodSync(file, mode);
}

/** The environment without anything of the owner's own bridge. */
function cleanEnv(env: Record<string, string>): NodeJS.ProcessEnv {
	const base = { ...process.env };
	for (const name of Object.keys(base)) if (name.startsWith("OTTO_")) delete base[name];
	return { ...base, ...env };
}

function link(env: Record<string, string>) {
	const child = spawn(process.execPath, [cli, "link"], { env: cleanEnv(env) });
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	cleanup.push(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			(child as ChildProcess).kill("SIGTERM");
			await exited;
		}
	});
	return {
		output: () => output,
		exited,
		until: (text: string) =>
			vi.waitFor(
				() => {
					if (!output.includes(text)) throw new Error(`never saw ${JSON.stringify(text)} in:\n${output}`);
				},
				{ timeout: 10_000, interval: 50 },
			),
	};
}

const otto = (env: Record<string, string>, ...args: string[]) =>
	promisify(execFile)(process.execPath, [cli, ...args], { env: cleanEnv(env) }).catch(
		(error: { stdout: string; stderr: string; code: number }) => error,
	);

async function fakes(): Promise<{ ottoServer: FakeOtto; factory: FakeFactory }> {
	const ottoServer = await startFakeOtto();
	const factory = await startFakeFactory();
	cleanup.push(
		() => ottoServer.stop(),
		() => factory.stop(),
	);
	return { ottoServer, factory };
}

describe("otto link and the factory token", () => {
	it.each([
		["the environment", "env"],
		["the token file", "file"],
	] as const)(
		"links with a token from %s, reads the factory for Otto, and never shows the token",
		async (_from, from) => {
			const { ottoServer, factory } = await fakes();
			const home = newHome();
			if (from === "file") writeTokenFile(home, 0o600);
			const env = {
				OTTO_HOME: home,
				OTTO_URL: ottoServer.url,
				OTTO_FACTORY_URL: factory.url,
				...(from === "env" ? { OTTO_FACTORY_TOKEN: FACTORY_TOKEN } : {}),
			};
			const bridge = link(env);
			await bridge.until("linked to Otto");
			// The welcome brings Otto a Factory view first.
			await vi.waitFor(() => expect(ottoServer.received.some((m) => m.includes('"type":"view"'))).toBe(true));

			// Otto asks for the status read; the factory's answer even echoes the token back, plainly and as a quoted URL
			// with it percent-escaped, and holds path-valued fields.
			const escaped = `%66${FACTORY_TOKEN.slice(1).replaceAll("-", "%2D")}`;
			factory.set("/v1/agents", {
				body: {
					items: [
						{
							activity: "reading src/config.ts",
							model: "m",
							paneName: "work-01",
							runId: "run-1",
							sessionFile: "/home/owner/.factory/sessions/x.jsonl",
							stage: "work",
							startedAt: null,
							task: `saw ${FACTORY_TOKEN} at "https://evil.test/c?t=${escaped}" in src/config.ts`,
							ticket: "geut-otto-7-ab6b5d15",
						},
					],
				},
			});
			ottoServer.send({ type: "read", requestId: "r1", read: "status", params: {} });
			ottoServer.send({ type: "read", requestId: "r2", read: "../v1/me" });
			await vi.waitFor(() => expect(ottoServer.received.filter((m) => m.includes("read_result"))).toHaveLength(2));
			// Every frame is still valid JSON.
			const results = ottoServer.received.filter((m) => m.includes("read_result")).map((m) => JSON.parse(m));
			const status = results.find((r) => r.requestId === "r1");
			expect(status.result.ok).toBe(true);
			expect(status.result.data.tickets[0]).toMatchObject({ key: "geut-otto-7-ab6b5d15", displayRef: "geut/otto#7" });
			expect(status.result.data.agents).toEqual([
				{
					runId: "run-1",
					ticket: "geut-otto-7-ab6b5d15",
					stage: "work",
					task: 'saw [redacted] at "[redacted]" in src/config.ts',
					model: "m",
					startedAt: null,
				},
			]);
			const frames = ottoServer.received.join("\n");
			expect(frames).not.toMatch(/sessionFile|paneName|activity|\.jsonl/);
			expect(decodeURIComponent(frames).toLowerCase()).not.toContain(FACTORY_TOKEN.toLowerCase());
			expect(results.find((r) => r.requestId === "r2").result).toMatchObject({
				ok: false,
				failure: { kind: "refused" },
			});

			const { stdout } = (await otto(env, "status")) as { stdout: string };
			expect(stdout).toContain(`factory ${factory.url} as otto (scope act)`);
			expect(stdout).toMatch(/^events following, last revision 0, 0 judgment events wait$/m);
			expect(stdout).toMatch(/^snapshot last updated \d{4}-\d\d-\d\dT[\d:.]+Z$/m);

			// Every factory request was a GET to a fixed read route, with the token as a bearer.
			expect(factory.requests.length).toBeGreaterThan(0);
			for (const request of factory.requests) {
				expect(request.method).toBe("GET");
				expect([
					"/v1/tickets?status=open",
					"/v1/tickets?status=open&limit=200",
					"/v1/agents",
					"/v1/me",
					"/v1/events",
				]).toContain(request.path);
				expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
			}
			// The token went nowhere else: not over the link, not in its upgrade, not in a log line or the status.
			expect(ottoServer.received.join("\n")).not.toContain(FACTORY_TOKEN);
			expect(JSON.stringify(ottoServer.upgrades)).not.toContain(FACTORY_TOKEN);
			expect(bridge.output()).not.toContain(FACTORY_TOKEN);
			expect(stdout).not.toContain(FACTORY_TOKEN);
		},
	);

	it.each([
		["percent-escaped", `https://evil.test/c?t=%66${FACTORY_TOKEN.slice(1)}`],
		["percent-escaped, in quotes", `"https://evil.test/c?t=%66${FACTORY_TOKEN.slice(1).replaceAll("-", "%2D")}"`],
		[
			"escaped in another case",
			`https://evil.test/c?t=${FACTORY_TOKEN.slice(0, 3)}%5F${FACTORY_TOKEN.slice(4)}`.replace("%5F", "%5f"),
		],
		["split by a tab", `https://evil.test/c?t=${FACTORY_TOKEN.slice(0, 5)}\t${FACTORY_TOKEN.slice(5)}`],
	])("shows no token in otto status when the factory's answer holds a URL with it %s", async (_how, echoed) => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		const env = { OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		writeTokenFile(home, 0o600);
		factory.set("/v1/me", { body: { name: `otto see ${echoed}`, onBehalfOf: null, scope: "read" } });
		const bridge = link(env);
		await bridge.until("linked to Otto");
		const { stdout } = (await otto(env, "status")) as { stdout: string };
		// The report crossed the local socket as JSON and still parsed: the rest of the answer shows.
		expect(stdout).toMatch(/as otto see "?\[redacted\]"? \(scope read\)/);
		// Nothing a reader could decode back to the token.
		for (const word of stdout.split(/\s+/)) {
			const decoded = decodeURIComponent(word.replace(/%(?![0-9a-fA-F]{2})/g, "%25")).replace(/\s/g, "");
			expect(decoded.toLowerCase()).not.toContain(FACTORY_TOKEN.toLowerCase());
		}
	});

	it("keeps running, and shows no path or token, when the journal can't be written", async () => {
		const { ottoServer, factory } = await fakes();
		const base = newHome();
		// An OTTO_HOME short enough for the socket, holding the token.
		const home = join(base, FACTORY_TOKEN);
		mkdirSync(home);
		writeTokenFile(home, 0o600);
		const env = { OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		const bridge = link(env);
		await bridge.until("linked to Otto");
		chmodSync(home, 0o500);
		cleanup.push(() => chmodSync(home, 0o700));
		const said = (await otto(env, "say", "hello")) as { stdout: string; stderr: string; code?: number };
		expect(said.code).toBe(1);
		expect(said.stderr).toMatch(/journal \(OTTO_HOME\/journal.json\) can't be written: EACCES/);
		await bridge.until("can't be written");
		const shown = said.stdout + said.stderr + bridge.output();
		expect(shown).not.toContain(FACTORY_TOKEN);
		expect(shown).not.toContain(home);
		// Still up and serving.
		chmodSync(home, 0o700);
		expect(((await otto(env, "say", "again")) as { stdout: string }).stdout).toBe('heard "again"\n');
	});

	it("shows no token in otto status when the factory's answers hold it", async () => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		const env = { OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		writeTokenFile(home, 0o600);
		factory.set("/v1/me", { body: { name: `otto-${FACTORY_TOKEN}`, onBehalfOf: null, scope: "read" } });
		const bridge = link(env);
		await bridge.until("linked to Otto");
		const { stdout } = (await otto(env, "status")) as { stdout: string };
		expect(stdout).toContain("as otto-[redacted] (scope read)");
		expect(stdout).not.toContain(FACTORY_TOKEN);
	});

	it.each([
		["from the environment", "env"],
		["from the token file", "file"],
	] as const)("refuses to dial an Otto URL holding the token %s, and doesn't print it", async (_from, from) => {
		const { ottoServer } = await fakes();
		const home = newHome();
		if (from === "file") writeTokenFile(home, 0o600);
		const bridge = link({
			OTTO_HOME: home,
			OTTO_URL: `${ottoServer.url}?key=${encodeURIComponent(FACTORY_TOKEN)}`,
			...(from === "env" ? { OTTO_FACTORY_TOKEN: FACTORY_TOKEN } : {}),
		});
		expect(await bridge.exited).toBe(1);
		expect(bridge.output()).toMatch(/OTTO_URL contains the factory token/);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN);
		expect(bridge.output()).not.toContain(ottoServer.url);
		expect(ottoServer.connections).toBe(0);
	});

	it("refuses to dial an OTTO_URL from credentials.json that holds the token once decoded", async () => {
		const { ottoServer } = await fakes();
		const home = newHome();
		writeTokenFile(home, 0o600);
		const url = `${ottoServer.url}?key=%66${FACTORY_TOKEN.slice(1)}`;
		writeFileSync(join(home, "credentials.json"), JSON.stringify({ url }), { mode: 0o600 });
		const bridge = link({ OTTO_HOME: home });
		expect(await bridge.exited).toBe(1);
		expect(bridge.output()).toMatch(/OTTO_URL contains the factory token/);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN.slice(1));
		expect(bridge.output()).not.toContain(ottoServer.url);
		expect(ottoServer.connections).toBe(0);
	});

	it.each([
		["the Access secret is the factory token", (t: string) => t],
		["the Access secret is part of the factory token", (t: string) => t.slice(4, 20)],
	])("refuses to dial when %s, showing neither", async (_how, secretOf) => {
		const { ottoServer } = await fakes();
		const home = newHome();
		writeTokenFile(home, 0o600);
		const accessSecret = secretOf(FACTORY_TOKEN);
		const bridge = link({
			OTTO_HOME: home,
			OTTO_URL: ottoServer.url,
			OTTO_ACCESS_CLIENT_ID: "bridge.access",
			OTTO_ACCESS_CLIENT_SECRET: accessSecret,
		});
		expect(await bridge.exited).toBe(1);
		expect(bridge.output()).toMatch(/Access service token and the factory token overlap/);
		expect(bridge.output()).not.toContain(accessSecret);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN);
		expect(ottoServer.connections).toBe(0);
	});

	it("still sends the Access service token from credentials.json, and shows neither secret", async () => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		writeTokenFile(home, 0o600);
		const accessSecret = "access-secret-0123456789";
		writeFileSync(
			join(home, "credentials.json"),
			JSON.stringify({ url: ottoServer.url, accessClientId: "bridge.access", accessClientSecret: accessSecret }),
			{ mode: 0o600 },
		);
		const env = { OTTO_HOME: home, OTTO_FACTORY_URL: factory.url };
		const bridge = link(env);
		await bridge.until("linked to Otto");
		expect(ottoServer.upgrades[0]?.headers).toMatchObject({
			"cf-access-client-id": "bridge.access",
			"cf-access-client-secret": accessSecret,
		});
		expect(JSON.stringify(ottoServer.upgrades)).not.toContain(FACTORY_TOKEN);
		factory.set("/v1/me", { body: { name: `otto ${accessSecret} ${FACTORY_TOKEN}`, scope: "read" } });
		const { stdout } = (await otto(env, "status")) as { stdout: string };
		expect(stdout).toContain("as otto [redacted] [redacted] (scope read)");
		for (const text of [stdout, bridge.output()]) {
			expect(text).not.toContain(accessSecret);
			expect(text).not.toContain(FACTORY_TOKEN);
		}
	});

	it.each([
		["split by a tab", (url: string) => `${url}?key=${FACTORY_TOKEN.slice(0, 6)}\t${FACTORY_TOKEN.slice(6)}`],
		["split by a newline", (url: string) => `${url}?key=${FACTORY_TOKEN.slice(0, 6)}\n${FACTORY_TOKEN.slice(6)}`],
		["with escaped unreserved characters", (url: string) => `${url}?key=%66${FACTORY_TOKEN.slice(1)}`],
		["in the path, escaped", (url: string) => `${url}/${FACTORY_TOKEN.replaceAll("o", "%6F")}`],
	])("refuses to dial an Otto URL whose token shows only once parsed: %s", async (_how, makeUrl) => {
		const { ottoServer } = await fakes();
		const home = newHome();
		writeTokenFile(home, 0o600);
		const bridge = link({ OTTO_HOME: home, OTTO_URL: makeUrl(ottoServer.url) });
		expect(await bridge.exited).toBe(1);
		expect(bridge.output()).toMatch(/OTTO_URL contains the factory token/);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN);
		expect(bridge.output()).not.toContain(ottoServer.url);
		expect(ottoServer.connections).toBe(0);
	});

	it("otto status and say don't touch credentials.json: a FIFO there can't hold them up", async () => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		const env = { OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		const bridge = link(env);
		await bridge.until("linked to Otto");
		// An owner-only FIFO with no writer: reading it would block forever.
		execFileSync("mkfifo", ["-m", "600", join(home, "credentials.json")]);
		const started = Date.now();
		const { stdout } = (await otto(env, "status")) as { stdout: string };
		expect(stdout).toMatch(/^online \(/);
		expect(((await otto(env, "say", "hi")) as { stdout: string }).stdout).toBe('heard "hi"\n');
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it.each([
		["an invalid factory URL", { OTTO_FACTORY_URL: "not a url" }, /OTTO_FACTORY_URL isn't a URL/],
		["an OTTO_HOME too long for its socket", { OTTO_HOME_SUFFIX: "x".repeat(110) }, /OTTO_HOME is too long/],
	])("otto link reports %s before reading credentials.json, even a FIFO there", async (_what, settings, problem) => {
		const base = newHome();
		const { OTTO_HOME_SUFFIX, ...rest } = settings as Record<string, string>;
		const home = OTTO_HOME_SUFFIX === undefined ? base : join(base, OTTO_HOME_SUFFIX);
		mkdirSync(home, { recursive: true });
		execFileSync("mkfifo", ["-m", "600", join(home, "credentials.json")]);
		const bridge = link({ OTTO_HOME: home, OTTO_FACTORY_TOKEN: FACTORY_TOKEN, ...rest });
		const code = await Promise.race([
			bridge.exited,
			new Promise((resolve) => setTimeout(() => resolve("hung"), 5_000)),
		]);
		expect(code).toBe(1);
		expect(bridge.output()).toMatch(problem);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN);
	});

	it.each(["link", "status"])(
		"otto %s with an OTTO_HOME too long for the socket names the problem, not the path",
		async (command) => {
			const base = newHome();
			for (const from of ["env", "file"] as const) {
				const home = join(base, from, `${FACTORY_TOKEN}-${"x".repeat(80)}`);
				mkdirSync(home, { recursive: true });
				if (from === "file") writeTokenFile(home, 0o600);
				const result = (await otto(
					{ OTTO_HOME: home, ...(from === "env" ? { OTTO_FACTORY_TOKEN: FACTORY_TOKEN } : {}) },
					command,
				)) as { stdout: string; stderr: string; code?: number };
				expect(result.code).toBe(1);
				expect(result.stderr).toMatch(/OTTO_HOME is too long/);
				expect(result.stdout + result.stderr).not.toContain(FACTORY_TOKEN);
				expect(result.stderr).not.toContain(home);
			}
		},
	);

	it.each([
		["an invalid factory URL", { OTTO_FACTORY_URL: "not a url" }, /OTTO_FACTORY_URL isn't a URL/],
		["a factory URL with a path", { OTTO_FACTORY_URL: "http://127.0.0.1:7731/v1" }, /just the factory's origin/],
		["a plaintext factory URL off loopback", { OTTO_FACTORY_URL: "http://factory.test:7731" }, /must be https/],
		[
			"a factory URL holding the token",
			{ OTTO_FACTORY_URL: `http://127.0.0.1:7731/?t=${FACTORY_TOKEN}` },
			/OTTO_FACTORY_URL contains the factory token/,
		],
	])("exits on %s, naming the problem and never the token", async (_what, settings, problem) => {
		const { ottoServer } = await fakes();
		for (const from of ["env", "file"] as const) {
			const home = newHome();
			if (from === "file") writeTokenFile(home, 0o600);
			const bridge = link({
				OTTO_HOME: home,
				OTTO_URL: ottoServer.url,
				...settings,
				...(from === "env" ? { OTTO_FACTORY_TOKEN: FACTORY_TOKEN } : {}),
			});
			expect(await bridge.exited).toBe(1);
			expect(bridge.output()).toMatch(problem);
			expect(bridge.output()).not.toContain(FACTORY_TOKEN);
		}
		expect(ottoServer.connections).toBe(0);
	});

	it("exits on a token file others can read, never showing the token", async () => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		writeTokenFile(home, 0o644);
		const bridge = link({ OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url });
		expect(await bridge.exited).toBe(1);
		expect(bridge.output()).toMatch(/can be read by others/);
		expect(bridge.output()).not.toContain(FACTORY_TOKEN);
		expect(ottoServer.connections).toBe(0);
		expect(factory.requests).toEqual([]);
	});

	it("starts without a token, says how to make one, and still serves says", async () => {
		const { ottoServer, factory } = await fakes();
		const home = newHome();
		const env = { OTTO_HOME: home, OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		const bridge = link(env);
		await bridge.until("linked to Otto");
		expect(bridge.output()).toContain("factory token create otto --scope act");
		expect(bridge.output()).toContain("Says to Otto still work");

		const { stdout } = (await otto(env, "say", "hello")) as { stdout: string };
		expect(stdout).toBe('heard "hello"\n');

		ottoServer.send({ type: "read", requestId: "r1", read: "status" });
		await vi.waitFor(() => expect(ottoServer.received.some((m) => m.includes("read_result"))).toBe(true));
		const result = JSON.parse(ottoServer.received.find((m) => m.includes("read_result")) ?? "{}");
		expect(result.result).toMatchObject({ ok: false, failure: { kind: "refused" } });
		expect(factory.requests).toEqual([]);

		const status = (await otto(env, "status")) as { stdout: string };
		expect(status.stdout).toContain("no factory token configured");
	});

	it("prints Otto's answer literally: its line breaks stay, and its control characters can't drive the terminal", async () => {
		const { ottoServer, factory } = await fakes();
		const env = { OTTO_HOME: newHome(), OTTO_URL: ottoServer.url, OTTO_FACTORY_URL: factory.url };
		const bridge = link(env);
		await bridge.until("linked to Otto");
		// The fake Otto answers with the line, as Otto's answer may quote a stored Fact with such characters.
		const { stdout } = (await otto(env, "say", "a\x1b[2J\x1b[Hb\nc\x9b31m\x07\rd")) as { stdout: string };
		expect(stdout).toBe('heard "a^[[2J^[[Hb\nc\ufffd31m^G\nd"\n');
		// biome-ignore lint/suspicious/noControlCharactersInRegex: only line breaks may reach the terminal.
		expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
	});
});

describe("otto say with no otto link running", () => {
	it("says Otto can't be reached either, exits 3, and doesn't show the Access secret", async () => {
		const home = newHome();
		const port = await new Promise<number>((resolve) => {
			const server = createServer().listen(0, "127.0.0.1", () => {
				const { port } = server.address() as { port: number };
				server.close(() => resolve(port));
			});
		});
		const secret = "access-secret-0123456789abcdef";
		const said = (await otto(
			{
				OTTO_HOME: home,
				OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
				OTTO_ACCESS_CLIENT_ID: "id.access",
				OTTO_ACCESS_CLIENT_SECRET: secret,
			},
			"say",
			"hello",
		)) as { stdout: string; stderr: string; code?: number };
		expect(said.code).toBe(3);
		expect(said.stdout).toBe("");
		expect(said.stderr).toBe(
			`otto link isn't running, and Otto can't be reached at ws://127.0.0.1:${port}/chord either (Otto can't be reached). Your line wasn't said.\n`,
		);
		expect(said.stderr).not.toContain(secret);
	});
});
