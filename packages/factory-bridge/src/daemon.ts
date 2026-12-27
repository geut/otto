// The laptop tools' side on the bridge: for each session Otto opens, the pi-env daemon this machine's own npm package
// ships, in the directory `otto link` started in. Its stdin and stdout are the session's bytes. It stops everything it
// started when its stdin ends, so none of it outlives the session or the bridge. No daemon binary is ever sent anywhere.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { localDaemon } from "@earendil-works/pi-env";
import { withoutSecrets } from "./command.ts";
import { frameMasker, type Mask } from "./env-frames.ts";

/** The most bytes handed on at once, about a pipe's read: a frame can be 16 MiB, too much for one message of the link. */
const MAX_DATA_BYTES = 64 * 1024;

export type DaemonEvents = {
	/** Bytes from its stdout, the bridge's secrets masked. */
	data(bytes: Uint8Array): void;
	/** Text from its stderr. */
	log(text: string): void;
	/** It exited, or couldn't be started; nothing after this. */
	end(reason: string): void;
};

export type Daemon = {
	write(bytes: Uint8Array): void;
	/** End its stdin: it stops its commands and exits. */
	close(): void;
};

/** The laptop as the link offers it to Otto. */
export type Laptop = {
	/** The directory its daemons run in. */
	readonly cwd: string;
	/** Start a daemon serving `token`. Throws, saying why, when this machine has none. */
	open(token: string, events: DaemonEvents): Daemon;
};

export type LaptopOptions = {
	readonly cwd: string;
	readonly log: (line: string) => void;
	/** Masks the bridge's secrets in what a daemon sends (`Redactor.mask`). */
	readonly mask: Mask;
	readonly env?: NodeJS.ProcessEnv;
	/** This machine's daemon binary; throws when pi-env has none for it. */
	readonly locate?: () => string;
};

/** This machine for Otto's laptop tools. Where pi-env has no daemon for it, says so once, and refuses each session. */
export function laptop({ cwd, log, mask, env = process.env, locate = localDaemon }: LaptopOptions): Laptop {
	let binary: string;
	try {
		binary = locate();
	} catch (error) {
		const reason = `Otto's laptop tools are unavailable on this machine: ${error instanceof Error ? error.message : String(error)}`;
		log(reason);
		return {
			cwd,
			open: () => {
				throw new Error(reason);
			},
		};
	}
	return { cwd, open: (token, events) => startDaemon(binary, token, { cwd, env: withoutSecrets(env) }, mask, events) };
}

function startDaemon(
	binary: string,
	token: string,
	options: { cwd: string; env: NodeJS.ProcessEnv },
	mask: Mask,
	events: DaemonEvents,
): Daemon {
	const child: ChildProcessWithoutNullStreams = spawn(binary, ["serve", "--token", token], {
		...options,
		stdio: "pipe",
		windowsHide: true,
	});
	let ended = false;
	const end = (reason: string) => {
		if (ended) return;
		ended = true;
		events.end(reason);
	};
	const frames = frameMasker(token, mask);
	child.stdout.on("data", (chunk: Buffer) => {
		if (ended) return;
		try {
			for (const frame of frames(chunk)) {
				for (let at = 0; at < frame.length; at += MAX_DATA_BYTES) events.data(frame.subarray(at, at + MAX_DATA_BYTES));
			}
		} catch {
			// Nothing of it may go on unmasked, so the session ends here.
			child.kill();
			end("the laptop's pi-env daemon sent something the bridge can't read, so it was stopped");
		}
	});
	child.stderr.setEncoding("utf8").on("data", (text: string) => events.log(text));
	// Written to after it exited: its end says so.
	child.stdin.on("error", () => {});
	// Only the code: the message names the binary's path.
	child.once("error", (error: NodeJS.ErrnoException) =>
		end(`the laptop's pi-env daemon couldn't be started (${error.code ?? "unknown error"})`),
	);
	// After its output closed, so all of it went first.
	child.once("close", (code, signal) => end(`the laptop's pi-env daemon exited (${signal ?? code})`));
	return { write: (bytes) => void child.stdin.write(bytes), close: () => void child.stdin.end() };
}
