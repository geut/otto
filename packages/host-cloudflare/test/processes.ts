// The end-to-end tests' processes: `wrangler dev` hosting Otto's test Worker, and the bridge's CLI.
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextUtcMidnight } from "@otto/core";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const wranglerBin = join(root, "node_modules/wrangler/bin/wrangler.js");
export const cli = join(root, "packages/factory-bridge/src/cli.ts");
export const config = join(root, "packages/host-cloudflare/test/wrangler.jsonc");

export const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child in its own process group, so killing it takes workerd down too. `name` labels its output. */
export function start({ name, args, env }: { name: string; args: string[]; env: Record<string, string> }) {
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

/**
 * An idle object's alarm: the next 00:00 UTC, when the daily budget's new day starts, or the next Digest (`nextDigest`,
 * epoch milliseconds) when a schedule is set and it comes first. Nothing else is due, so it is the only alarm, and it
 * doesn't keep the object from hibernating.
 */
export const idleAlarm = (nextDigest: number | null = null) =>
	Math.min(nextUtcMidnight(Date.now()), nextDigest ?? Number.POSITIVE_INFINITY);
