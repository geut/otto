// The end-to-end tests' processes: `wrangler dev` hosting Otto's test Worker, and the bridge's CLI.
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextUtcMidnight } from "@otto/core";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const wranglerBin = join(root, "node_modules/wrangler/bin/wrangler.js");
export const cli = join(root, "packages/factory-bridge/src/cli.ts");
export const config = join(root, "packages/host-cloudflare/test/wrangler.jsonc");

// Below the ports the kernel hands out by itself (from 32768 on Linux, 49152 on macOS) to a `listen(0)` or an outgoing
// connection, so neither can take one of these between `freePort` and the server that binds it, or during a restart.
const FIRST_PORT = 20_000;
const LAST_PORT = 32_000;
const BLOCK = 100;

/** Listens on `port`, or answers `undefined` when it is taken. */
const listenOn = (port: number) =>
	new Promise<Server | undefined>((resolve, reject) => {
		const server = createServer();
		server.once("error", (error: NodeJS.ErrnoException) =>
			error.code === "EADDRINUSE" ? resolve(undefined) : reject(error),
		);
		server.listen(port, "127.0.0.1", () => resolve(server));
	});

/**
 * This process's ports. It claims a block by listening on its first port for as long as it lives, so no other test file
 * (another worker, or a run in another checkout) gives out the block's other ports, even while nothing listens on them.
 */
async function* claimPorts(): AsyncGenerator<number, never> {
	for (let block = FIRST_PORT; block < LAST_PORT; block += BLOCK) {
		const claim = await listenOn(block);
		if (!claim) continue;
		claim.unref();
		for (let port = block + 1; port < block + BLOCK; port++) {
			// Something that doesn't claim blocks may listen here.
			const probe = await listenOn(port);
			if (!probe) continue;
			await new Promise((resolve) => probe.close(resolve));
			yield port;
		}
	}
	throw new Error(`no free port left from ${FIRST_PORT} to ${LAST_PORT}`);
}
const ports = claimPorts();

/** A free port on 127.0.0.1 that stays this test file's: to bind later, or again after a restart. Never the same twice. */
export const freePort = async () => (await ports.next()).value;

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A child in its own process group, so killing it takes workerd down too. `name` labels its output; it runs in `cwd`,
 * the repository's root by default.
 */
export function start({
	name,
	args,
	env,
	cwd = root,
}: {
	name: string;
	args: string[];
	env: Record<string, string>;
	cwd?: string;
}) {
	const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, detached: true });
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

/**
 * An idle object's alarm: the next 00:00 UTC, when the daily budget's new day starts, or the next Digest (`nextDigest`,
 * epoch milliseconds) when a schedule is set and it comes first. Nothing else is due, so it is the only alarm, and it
 * doesn't keep the object from hibernating.
 */
export const idleAlarm = (nextDigest: number | null = null) =>
	Math.min(nextUtcMidnight(Date.now()), nextDigest ?? Number.POSITIVE_INFINITY);
