// `laptop_run`'s side on the bridge: one shell command, run with `bash -c` in the directory `otto link` started in, in a
// process group of its own, so a `cancel` or its deadline stops it and every process it started. A supervisor process
// (`command-supervisor.ts`) holds the group, the deadline and the kill: it stops the command when the bridge goes away
// too, so no command outlives the bridge that ran it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { RunResult } from "@otto/core/protocol";

/** The tail of a command's combined output that comes back to Otto. */
export const OUTPUT_LIMIT = 16 * 1024;
/**
 * Kept beyond the limit and redacted with it, then dropped: a secret (at most 512 characters) cut by the limit would
 * show its tail unredacted, so the cut happens only after redaction, inside this margin.
 */
const MARGIN = 1024;
/** The bridge's secrets in its environment: a command never gets them. */
const SECRET_ENV = ["OTTO_FACTORY_TOKEN", "OTTO_ACCESS_CLIENT_ID", "OTTO_ACCESS_CLIENT_SECRET"];

/**
 * `env` without the bridge's secrets, for a process Otto's commands run in. In any case: Windows reads a variable
 * whatever its name's case, but a copy of `process.env` keeps the name as it was set.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_ENV.includes(name.toUpperCase())));
}

/** How the supervisor says the command ended. */
type Ended = { kind: "done"; exitCode: number } | { kind: "stopped"; detail: string };

const SUPERVISOR = fileURLToPath(new URL("./command-supervisor.ts", import.meta.url));

export type RunningCommand = {
	readonly result: Promise<RunResult>;
	/** Stop the command and its children. Its result then says it was stopped, and why (`reason`). */
	cancel(reason?: string): void;
};

export type CommandOptions = {
	readonly cwd: string;
	/** Scrubs the bridge's secrets from the output, before it is cut to its tail. */
	readonly redact?: (text: string) => string;
	readonly env?: NodeJS.ProcessEnv;
};

/** The command in a `command` run's params, or undefined when they are anything but `{command: <text>}`. */
export function commandOf(params: unknown): string | undefined {
	if (typeof params !== "object" || params === null || Array.isArray(params)) return undefined;
	const entries = Object.entries(params);
	if (entries.length !== 1) return undefined;
	const [name, value] = entries[0] ?? [];
	return name === "command" && typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Run `command` until it ends, `cancel` is called, or `deadline` (epoch milliseconds) passes. Never rejects: its result
 * is the exit code and the tail of the output, or why there is none.
 */
export function runCommand(command: string, deadline: number, options: CommandOptions): RunningCommand {
	const redact = options.redact ?? ((text: string) => text);
	const env = withoutSecrets(options.env ?? process.env);
	let tail = Buffer.alloc(0);
	let truncated = false;
	const keep = (chunk: Buffer) => {
		tail = Buffer.concat([tail, chunk]);
		if (tail.length > OUTPUT_LIMIT + MARGIN) {
			tail = tail.subarray(tail.length - OUTPUT_LIMIT - MARGIN);
			truncated = true;
		}
	};
	const output = () => {
		const text = redact(tail.toString("utf8"));
		return truncated ? text.slice(MARGIN).slice(-OUTPUT_LIMIT) : text.slice(-OUTPUT_LIMIT);
	};

	const cantStart = {
		result: Promise.resolve<RunResult>({
			ok: false,
			failure: { kind: "refused", reason: "the command couldn't be started" },
		}),
		cancel: () => {},
	};
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(process.execPath, [SUPERVISOR, String(deadline), command], {
			cwd: options.cwd,
			env,
			stdio: ["ignore", "pipe", "ignore", "ipc"],
			// A session of its own, apart from the bridge's process group: a terminal hangup or Ctrl-C to that group
			// doesn't kill it, so it outlives the bridge long enough to stop the command (on the IPC channel closing).
			detached: true,
		});
	} catch {
		return cantStart;
	}
	child.stdout?.on("data", keep);
	let ended: Ended | undefined;
	child.on("message", (message) => {
		ended ??= message as Ended;
	});
	let settled = false;
	const result = new Promise<RunResult>((resolve) => {
		const finish = (failed: boolean) => {
			if (settled) return;
			settled = true;
			if (failed || ended === undefined) {
				resolve({ ok: false, failure: { kind: "interrupted", detail: "the command's supervisor stopped" } });
			} else if (ended.kind === "stopped") {
				resolve({ ok: false, failure: { kind: "interrupted", detail: ended.detail } });
			} else {
				resolve({ ok: true, data: { exitCode: ended.exitCode, output: output() } });
			}
		};
		child.once("error", () => finish(true));
		// After its stdout closed, so the output is whole.
		child.once("close", () => finish(false));
	});
	return {
		result,
		// Effective until the run settles: the supervisor stops the group, background children included.
		cancel: (reason = "Otto cancelled it") => {
			if (settled) return;
			try {
				child.send({ cancel: reason });
			} catch {
				child.kill("SIGTERM");
			}
		},
	};
}
