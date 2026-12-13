// End to end on a real workerd: `wrangler dev` hosts Otto (with a scripted model), `otto link` dials it, `otto say`
// talks through the link. Stops workerd hard midway, and waits for Otto to hibernate.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const wranglerBin = join(root, "node_modules/wrangler/bin/wrangler.js");
const cli = join(root, "packages/factory-bridge/src/cli.ts");
const config = join(root, "packages/host-cloudflare/test/wrangler.jsonc");

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child in its own process group, so killing it takes workerd down too. `name` labels its output. */
function start({ name, args, env }: { name: string; args: string[]; env: Record<string, string> }) {
	const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, detached: true });
	let output = "";
	child.stdout?.on("data", (chunk) => (output += chunk));
	child.stderr?.on("data", (chunk) => (output += chunk));
	return {
		name,
		child,
		output: () => output,
		async until(text: string, timeoutMs = 60_000) {
			const deadline = Date.now() + timeoutMs;
			while (!output.includes(text)) {
				if (Date.now() > deadline || child.exitCode !== null) {
					throw new Error(`never saw ${JSON.stringify(text)} in:\n${output}`);
				}
				await sleep(100);
			}
		},
		kill(signal: NodeJS.Signals = "SIGKILL") {
			try {
				process.kill(-(child as ChildProcess & { pid: number }).pid, signal);
			} catch {}
		},
	};
}

describe("Otto in its Durable Object, through the factory bridge", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let env: Record<string, string>;
	let host: ReturnType<typeof start>;
	let bridge: ReturnType<typeof start>;

	const startHost = async () => {
		const inspector = await freePort();
		host = start({
			name: "wrangler dev",
			args: [
				wranglerBin,
				"dev",
				"-c",
				config,
				"--ip",
				"127.0.0.1",
				"--port",
				String(port),
				"--inspector-port",
				String(inspector),
			].concat(["--persist-to", state, "--show-interactive-dev-session=false"]),
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};
	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			instance: string;
			alarm: number | null;
			bridges: number;
		};

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		// Short: the bridge's Unix socket lives here.
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		env = { OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		await startHost();
	});

	// A failed test shows what workerd and the bridge said, so a CI run can be read without rerunning it.
	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);

	afterAll(() => {
		for (const child of children) child.kill();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("answers the close handshake itself", async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		const closed = new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code)));
		ws.close(1000);
		// Without the object's own close, this socket sits in CLOSING (spikes/parked-tool).
		const code = await Promise.race([closed, sleep(2_000).then(() => "still closing")]);
		expect(code).toBe(1000);
	});

	it("links, and answers `otto say` through the bridge", async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
		const { stdout } = await otto("say", "hello");
		expect(stdout).toBe('heard "hello" (line 1)\n');
		expect((await otto("status")).stdout).toMatch(/^online .* 0 unanswered/);
	});

	it("hibernates while the bridge is linked and nothing is to do", async () => {
		const before = await debug();
		expect(before).toMatchObject({ bridges: 1, alarm: null });
		await sleep(20_000);
		const after = await debug();
		// A new instance on the same socket: the object hibernated, so no timer was left pending.
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: null });
	});

	it("carries the Conversation on after the runtime is killed mid-run", async () => {
		// The scripted model takes 4 s over a line starting with "slow": stop workerd while it thinks.
		const slow = otto("say", "slow, while you're stopped");
		await sleep(1_500);
		host.kill();
		await host.child.exitCode;
		await bridge.until("Otto can't be reached");

		await startHost();
		await bridge.until("sending 1 unanswered say(s) again");
		expect((await slow).stdout).toBe(`heard "slow, while you're stopped" (line 2)\n`);
		expect((await otto("say", "still there?")).stdout).toBe('heard "still there?" (line 3)\n');
	});
});
