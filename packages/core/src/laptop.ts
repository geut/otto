// Otto's laptop tools: `read`, `write`, `edit`, `bash` and `list_files`, in the directory `otto link` runs in, through a
// pi-env daemon the bridge starts there (ADR-0001). The daemon's bytes cross the bridge's link, which a host hands Otto
// as a `LaptopPort`. The daemon starts on the first call and stops shortly after Otto goes idle; long commands stay with
// `laptop_run` (`parked.ts`).
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import {
	Connection,
	RemoteError,
	RemoteExecutionEnv,
	type Transport,
	type TransportEvents,
} from "@earendil-works/pi-env";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { literal } from "./conversation.ts";
import type { Gate } from "./gate.ts";
import type { GitHubReads } from "./github.ts";
import { HardLimitBroken, NotStarted, type Touches } from "./hard-limits.ts";

/** How long a `bash` command runs before it is stopped, unless the model asks for less or more; and the most it may. */
export const BASH_DEFAULT_SECONDS = 30;
export const BASH_MAX_SECONDS = 60;
/**
 * How long the connection stays open once Otto has nothing to run. While it is open, pi-env pings the daemon every 5 s
 * on a timer, and any pending timer keeps a Durable Object from hibernating.
 */
export const LAPTOP_IDLE_MS = 5_000;
/** The most `list_files` answers with, as pi's other tools bound their output. */
const LIST_MAX_ENTRIES = 2000;
const LIST_MAX_BYTES = 50 * 1024;

export const NO_BRIDGE_CONNECTED =
	"No factory bridge is connected, so the laptop can't be reached. It is while `otto link` runs there.";

/** The way to the owner's laptop: the bridge's link (`BridgeLink`, in a host). */
export interface LaptopPort {
	/** The directory the bridge runs in; undefined when no bridge can take a laptop call. */
	project(): string | undefined;
	/** Start a daemon serving `token` there, its output going to `events`. Rejects at once when no bridge is linked. */
	openSession(token: string, events: TransportEvents): Promise<Transport>;
	/**
	 * A laptop tool call is about to start: resolves once it may, with what to call when it has ended. A host whose
	 * bridge login has ended lets the calls in flight finish on it, and holds a new one until the bridge has logged in
	 * again. Rejects when `signal` aborts first.
	 */
	startCall?(signal?: AbortSignal): Promise<() => void>;
}

const notConnected = async (): Promise<never> => {
	throw new RemoteError({ code: "unknown", message: NO_BRIDGE_CONNECTED });
};
/** The port of an Otto with no bridge: every laptop call fails at once. */
export const NO_LAPTOP: LaptopPort = { project: () => undefined, openSession: notConnected };

export type LaptopEnv = {
	/** The environment as of now. */
	env(): ExecutionEnv;
	/** Run one tool call on the laptop, on the environment as of when the port let it start. */
	call<T>(run: (env: RemoteExecutionEnv) => Promise<T>, signal?: AbortSignal): Promise<T>;
	/** Whether Otto has work now. Without any, the daemon is stopped `idleMs` later, unless work starts again. */
	working(active: boolean): void;
	/** Stop the daemon, for good. */
	close(): void;
};

/**
 * The Harness's environment on the laptop. All its calls share one connection, which starts a daemon on the first one
 * and again after it was stopped or lost. Making an environment (the Harness does for each request, too) connects
 * nothing.
 */
export function laptopEnv(port: LaptopPort, idleMs: () => number | undefined = () => LAPTOP_IDLE_MS): LaptopEnv {
	/** Ends each session open now. The connection itself stays, so an environment made earlier can start a new one. */
	const open = new Set<() => void>();
	let active = true;
	let idle: ReturnType<typeof setTimeout> | undefined;
	/** One timer while a session is open and Otto is idle; none otherwise. */
	const follow = () => {
		if (active || open.size === 0) {
			clearTimeout(idle);
			idle = undefined;
			return;
		}
		if (idle !== undefined) return;
		const ms = idleMs();
		if (ms === undefined) return;
		idle = setTimeout(() => {
			idle = undefined;
			for (const end of [...open]) end();
		}, ms);
	};
	const connection = new Connection({
		transport: async (token, events) => {
			// Ended this way, the connection closes the transport below, which ends the daemon.
			const end = () => events.end("the laptop connection closed: Otto was idle");
			const forget = () => {
				open.delete(end);
				follow();
			};
			open.add(end);
			follow();
			try {
				const transport = await port.openSession(token, events);
				return {
					write: (data) => transport.write(data),
					close: () => {
						forget();
						transport.close();
					},
				};
			} catch (error) {
				forget();
				throw error;
			}
		},
	});
	// With no bridge there is no directory to work in: its own connection, so a call can't reach a bridge that links
	// meanwhile and run in the wrong place.
	const offline = new Connection({ transport: notConnected });
	const env = () => {
		const cwd = port.project();
		return cwd === undefined
			? new RemoteExecutionEnv({ connection: offline, id: "otto:offline", cwd: "/" })
			: new RemoteExecutionEnv({ connection, id: "otto:laptop", cwd });
	};
	return {
		env,
		call: async (run, signal) => {
			const ended = await port.startCall?.(signal);
			try {
				return await run(env());
			} finally {
				ended?.();
			}
		},
		working: (now) => {
			active = now;
			follow();
		},
		close: () => {
			connection.close();
			open.clear();
			follow();
		},
	};
}

const BashParameters = obj({
	command: str({ description: "Bash command to execute" }),
	timeout: opt(
		num({
			description: `Timeout in seconds: ${BASH_DEFAULT_SECONDS} by default, at most ${BASH_MAX_SECONDS}. The command is stopped then.`,
		}),
	),
});

const ListParameters = obj({
	path: opt(str({ description: "Directory to list (relative or absolute); the project's directory by default" })),
});

/**
 * A command's output with its control characters visible (`^[` for an escape). pi-durable would drop them, with the
 * whole escape sequence, from the output it keeps, so the owner would never see them. One character at a time, so a
 * sequence split over two chunks shows whole. Tabs, line feeds and carriage returns stay pi-durable's to handle.
 */
const visible = (chunk: string) =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
	chunk.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, literal);

/** No credential is longer: this much of the end of a text has the whole of one it may end in. */
const CREDENTIAL_MAX = 4_096;
/** The most text held back at once. */
const HELD_MAX = 64 * 1024;

/**
 * A running command's output on its way to the Harness, without credentials: the Harness stores it while the command
 * runs, and a call cut off too often ends with what it stored, through no hook. A token has no space in it, so the text
 * after the last one is held back until more of it comes: it may be the start of one. (The GitHub App's key has line
 * breaks, and is found line by line.) `end` passes on what is left.
 */
export function scrubbedOutput(
	output: ToolExecutionApi["output"],
	{ scrub, scrubPartial }: Pick<GitHubReads, "scrub" | "scrubPartial">,
) {
	let held = "";
	return {
		push(chunk: string, skipped?: Parameters<ToolExecutionApi["output"]>[1]) {
			let text = chunk;
			if (skipped !== undefined) {
				// What follows may start inside a credential, and what is held is followed by the gap: both join the gap.
				const space = text.search(/\s/);
				const cut = Math.min(space === -1 ? text.length : space, CREDENTIAL_MAX);
				const lost = held + text.slice(0, cut);
				const newlines = lost.split("\n").length - 1;
				output("", {
					bytes: skipped.bytes + Buffer.byteLength(lost),
					newlines: skipped.newlines + newlines,
					endsWithNewline: cut === 0 && skipped.endsWithNewline,
				});
				held = "";
				text = text.slice(cut);
			}
			// The Harness drops these, which would join the parts of a credential around one.
			held = scrub(held + text.replace(/[\r\ufff9-\ufffb]/g, ""));
			const space = held.search(/\s\S*$/);
			const ready = held.length - space - 1 > HELD_MAX ? held.length - CREDENTIAL_MAX : space + 1;
			if (ready > 0) output(held.slice(0, ready));
			held = held.slice(ready);
		},
		end() {
			const rest = scrubPartial(held);
			held = "";
			if (rest !== "") output(rest);
		},
	};
}

/**
 * The laptop tools, each call through `laptop` (`LaptopEnv.call`). Those that write go through `gate` first, so a call the
 * port would hold is judged before it waits. What `bash` prints has the credentials `scrubber` knows taken out.
 */
export function laptopExtension(
	laptop: Pick<LaptopEnv, "call">,
	gate: Gate,
	scrubber: Pick<GitHubReads, "scrub" | "scrubPartial">,
) {
	type Args<P extends object, D extends JsonValue> = Parameters<ToolRegistration<P, D>["execute"]>[0];
	/**
	 * `tool`, started when the port lets it, on the environment as of then: the one the Harness made may be stale. The
	 * hard limits on what it `touches` are checked again as it starts. Such a call throws `NotStarted` when the laptop
	 * can't be reached: nothing was sent there.
	 */
	const onLaptop = <P extends object, D extends JsonValue>(
		tool: ToolRegistration<P, D>,
		touches?: (args: Args<P, D>) => Touches,
	): ToolRegistration<P, D> => ({
		...tool,
		execute: (args, api, context) =>
			laptop.call(async (env) => {
				if (touches !== undefined) {
					// Before the limits, so they are as of the call's start however long the daemon takes to start.
					await env.connection.info(context.abortSignal).catch((error: unknown) => {
						context.abortSignal?.throwIfAborted();
						throw new NotStarted(error instanceof Error ? error.message : String(error), { cause: error });
					});
				}
				const limit = touches === undefined ? undefined : await gate.limit(touches(args), env.cwd);
				if (limit !== undefined) throw new HardLimitBroken(limit);
				context.abortSignal?.throwIfAborted();
				return tool.execute(args, { ...api, env }, context);
			}, context.abortSignal),
	});
	/** `tool` through the gate, and then on the laptop. */
	const gated = <P extends object, D extends JsonValue>(
		tool: ToolRegistration<P, D>,
		touches: (args: Args<P, D>) => Touches,
	) => gate(onLaptop(tool, touches), touches);
	const piBash = createBashTool();
	const bash = defineTool({
		...piBash,
		description:
			"Run a quick bash command on the owner's laptop, in the project's directory, and get its output (stdout and " +
			"stderr, the last 2000 lines or 50KB) and exit code. It is stopped after " +
			`${BASH_DEFAULT_SECONDS} seconds, or up to ${BASH_MAX_SECONDS} with timeout. For tests, builds or anything that ` +
			"may run longer, use laptop_run instead.",
		parameters: BashParameters,
		execute: async ({ command, timeout = BASH_DEFAULT_SECONDS }, api, context) => {
			if (timeout > BASH_MAX_SECONDS) {
				throw new NotStarted(
					`bash runs a command for at most ${BASH_MAX_SECONDS} seconds, so this one didn't run. Use laptop_run for longer work.`,
				);
			}
			if (!(timeout > 0)) throw new NotStarted("bash needs a timeout above 0 seconds, so this one didn't run.");
			const printed = scrubbedOutput(api.output, scrubber);
			const decoder = new TextDecoder();
			const output: typeof api.output = (chunk, skipped) =>
				printed.push(visible(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })), skipped);
			const retainedOutput = () => {
				printed.end();
				return api.retainedOutput();
			};
			const result = await piBash
				.execute({ command, timeout }, { ...api, output, retainedOutput }, context)
				.catch((error: unknown) => {
					// Stopped, or timed out: what it printed until then is kept too. A call that was stopped takes no more.
					if (!context.abortSignal?.aborted) printed.end();
					throw error;
				});
			// pi's bash tells the model only a nonzero exit code; 0 stays in the structured output, which it never sees.
			if (!result.isError)
				api.diagnostic({ severity: "info", code: "exit_code", message: "Command exited with code 0" });
			return result;
		},
	});
	const listFiles = defineTool({
		name: "list_files",
		description:
			"List the files below a directory of the project on the owner's laptop, one path per line, relative to that " +
			"directory; a directory ends with /. Skips .git, node_modules and what git ignores. At most " +
			`${LIST_MAX_ENTRIES} entries or ${LIST_MAX_BYTES / 1024}KB: list a subdirectory to see more.`,
		parameters: ListParameters,
		execute: async ({ path = "." }, api, context) => {
			const listing = await api.env?.listFiles?.(
				path,
				{ exclude: ["node_modules"], maxEntries: LIST_MAX_ENTRIES, maxBytes: LIST_MAX_BYTES },
				context,
			);
			if (listing === undefined) throw new Error("This environment can't list files");
			const { entries, truncated } = getOrThrow(listing);
			const lines = entries.map((entry) => (entry.kind === "directory" ? `${entry.path}/` : entry.path));
			if (lines.length === 0) lines.push("(no files)");
			if (truncated) lines.push("[The listing was cut short here: list a subdirectory to see more.]");
			return { output: [{ type: "text", text: lines.join("\n") }] };
		},
	});
	return defineExtension({
		name: "laptop",
		tools: [
			onLaptop(createReadTool()),
			gated(createWriteTool(), ({ path }) => ({ path })),
			gated(createEditTool(), ({ path }) => ({ path })),
			gated(bash, ({ command }) => ({ command })),
			onLaptop(listFiles),
		],
	});
}
