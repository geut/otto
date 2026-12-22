// The supervisor of one `laptop_run` command, started by `command.ts` as its own process. It runs `bash -c <command>` in
// a process group of its own and stops that group, everything the command started included, when the bridge cancels
// it, at its deadline, or when the bridge goes away (its IPC channel closes: a crash, a SIGKILL, a restart). So no
// command outlives the bridge that ran it, or its deadline. It forwards the command's combined output on its stdout and
// tells the bridge how the command ended over IPC: `{kind: "done", exitCode}` or `{kind: "stopped", detail}`.
//
// argv: <deadline epoch ms> <command>. Plain JavaScript syntax only: it runs from source with Node's type stripping.
import { spawn } from "node:child_process";

/** After SIGTERM, how long the group has before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** After the shell exits, how long its output may still take (a background child can hold it open). */
const DRAIN_MS = 1_000;

const [deadlineArg = "0", command = ""] = process.argv.slice(2);
const deadline = Number(deadlineArg);

// The bridge may be gone: writing to it must never stop the supervisor before it has stopped the group.
process.stdout.on("error", () => {});

const shell = spawn("bash", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
const group = shell.pid;

let stopped: string | undefined;
let reported = false;
let exitCode: number | undefined;
let killTimer: ReturnType<typeof setTimeout> | undefined;

const signalGroup = (signal: NodeJS.Signals) => {
	if (group === undefined) return;
	try {
		process.kill(-group, signal);
	} catch {}
};

const report = (message: { kind: "done"; exitCode: number } | { kind: "stopped"; detail: string }) => {
	if (reported) return;
	reported = true;
	clearTimeout(deadlineTimer);
	clearTimeout(killTimer);
	// Nothing of the group stays behind, whatever it started in the background.
	signalGroup("SIGKILL");
	const exit = () => process.exit(0);
	// Every byte of output already written goes out before the end is reported, and before the exit (which would
	// discard what is still queued): a write's callback comes after every earlier write. A broken pipe (the bridge is
	// gone) calls it with an error, and the exit follows.
	process.stdout.write("", () => {
		if (process.connected) process.send?.(message, () => exit());
		else exit();
		// The send may never call back if the bridge is going: exit anyway.
		setTimeout(exit, 500).unref();
	});
};

/** Stop the group: SIGTERM now, SIGKILL after a grace period. Works until the command's end is reported. */
const stop = (detail: string) => {
	if (reported || stopped !== undefined) return;
	stopped = detail;
	signalGroup("SIGTERM");
	killTimer = setTimeout(() => {
		signalGroup("SIGKILL");
		report({ kind: "stopped", detail });
	}, KILL_GRACE_MS);
};

const deadlineTimer = setTimeout(
	() => stop("it was stopped at its deadline"),
	Math.min(Math.max(0, deadline - Date.now()), 2 ** 31 - 1),
);

process.on("message", (message) => {
	const reason =
		typeof message === "object" && message !== null && "cancel" in message && typeof message.cancel === "string"
			? message.cancel
			: "Otto cancelled it";
	stop(reason);
});
process.on("disconnect", () => stop("the bridge stopped while it ran"));
// The bridge's fallback when IPC fails: the same stop.
process.on("SIGTERM", () => stop("Otto cancelled it"));
process.on("SIGINT", () => {});
// A terminal hangup: the bridge is going with its terminal. Stay up long enough to stop the group (this process runs in
// a session of its own, so a hangup to the bridge's group doesn't reach it; this covers one sent to it directly).
process.on("SIGHUP", () => stop("the bridge stopped while it ran"));

shell.stdout?.pipe(process.stdout, { end: false });
shell.stderr?.pipe(process.stdout, { end: false });

let open = 2;
const ended = () => {
	open -= 1;
	if (open === 0 && exitCode !== undefined) settle();
};
shell.stdout?.once("close", ended);
shell.stderr?.once("close", ended);

const settle = () => {
	if (stopped !== undefined) report({ kind: "stopped", detail: stopped });
	else report({ kind: "done", exitCode: exitCode ?? 128 });
};

shell.once("error", () => report({ kind: "stopped", detail: "the command couldn't be started" }));
shell.once("exit", (code, signal) => {
	exitCode = code ?? (signal === null ? 128 : 128 + (signalNumber[signal] ?? 0));
	if (open === 0) settle();
	// Output still held open by a child: wait a little, then end it (the group is killed on report).
	else setTimeout(settle, DRAIN_MS).unref();
});

const signalNumber: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
