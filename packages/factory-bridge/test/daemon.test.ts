// The laptop tools' side on the bridge: `Link` with binary messages on a `FakeSocket`, and this machine's real daemon.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { envFrame, parseEnvFrame } from "@otto/core/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DaemonEvents, type Laptop, laptop } from "../src/daemon.ts";
import { Journal } from "../src/journal.ts";
import { Link } from "../src/link.ts";
import { Redactor } from "../src/redact.ts";
import { type FakeSocket, fakeSockets } from "./fake-socket.ts";

const noMask = (bytes: Uint8Array) => bytes;
const TOKEN = "0123456789abcdef".repeat(2);
const welcome = { type: "welcome", protocol: 6 };
const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "otto-daemon-")));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const stop of cleanup.splice(0).reverse()) stop();
});

function start(
	offered: Laptop | undefined,
	log: (line: string) => void = () => {},
	redact: (text: string) => string = (text) => text,
) {
	const fake = fakeSockets();
	const link = new Link({
		url: "ws://otto.test/bridge",
		journal: new Journal(join(dir(), "journal.json")),
		socket: fake.factory,
		log,
		redact,
		...(offered ? { laptop: offered } : {}),
	});
	cleanup.push(() => link.stop());
	link.start();
	return fake;
}

/** A laptop whose daemons the test plays. */
function playedLaptop() {
	const opened: Array<{ token: string; events: DaemonEvents; written: number[][]; closed: boolean }> = [];
	const offered: Laptop = {
		cwd: "/project",
		open: (token, events) => {
			const session = { token, events, written: [] as number[][], closed: false };
			opened.push(session);
			return {
				write: (bytes) => void session.written.push([...bytes]),
				close: () => {
					session.closed = true;
				},
			};
		},
	};
	return { offered, opened };
}

const ofSession = (socket: FakeSocket) => socket.messages().filter((message) => message?.type.startsWith("env_"));

/** Otto's end of a session on `socket`: a pi-env connection whose transport is the socket. */
function remoteEnv(socket: FakeSocket, cwd: string) {
	const connection = new Connection({
		transport: async (token, events) => {
			const pump = setInterval(() => {
				for (const frame of socket.bytes.splice(0)) events.data(parseEnvFrame(frame.buffer)?.bytes ?? new Uint8Array());
			}, 5);
			cleanup.push(() => clearInterval(pump));
			socket.receive({ type: "env_open", token });
			return {
				write: (bytes) => socket.receive(envFrame(token, bytes).buffer),
				close: () => socket.receive({ type: "env_close", token }),
			};
		},
	});
	cleanup.push(() => connection.close());
	return new RemoteExecutionEnv({ connection, id: "test", cwd });
}

describe("Link's laptop sessions", () => {
	it("tells Otto its directory after the welcome, and carries a session's bytes, log and end", () => {
		const { offered, opened } = playedLaptop();
		const socket = start(offered).last;
		socket.open();
		expect(socket.messages()).not.toContainEqual({ type: "project", cwd: "/project" });
		socket.receive(welcome);
		expect(socket.messages()).toContainEqual({ type: "project", cwd: "/project" });

		socket.receive({ type: "env_open", token: TOKEN });
		socket.receive(envFrame(TOKEN, new Uint8Array([1, 2])).buffer);
		const [session] = opened;
		expect(session).toMatchObject({ token: TOKEN, written: [[1, 2]] });
		session?.events.data(new Uint8Array([3]));
		expect(socket.bytes.map((frame) => parseEnvFrame(frame.buffer))).toEqual([
			{ token: TOKEN, bytes: new Uint8Array([3]) },
		]);
		session?.events.log("warn");
		session?.events.end("exited (1)");
		expect(ofSession(socket)).toEqual([
			{ type: "env_log", token: TOKEN, text: "warn" },
			{ type: "env_end", token: TOKEN, reason: "exited (1)" },
		]);
	});

	it("starts nothing and takes no bytes before the welcome", () => {
		const { offered, opened } = playedLaptop();
		const socket = start(offered).last;
		socket.open();
		socket.receive({ type: "env_open", token: TOKEN });
		socket.receive(envFrame(TOKEN, new Uint8Array([1])).buffer);
		expect(opened).toEqual([]);
		expect(ofSession(socket)).toEqual([]);
	});

	it("ends the daemon when Otto closes the session, and when the link drops", () => {
		const { offered, opened } = playedLaptop();
		const socket = start(offered).last;
		socket.open();
		socket.receive(welcome);
		socket.receive({ type: "env_open", token: TOKEN });
		socket.receive({ type: "env_close", token: TOKEN });
		expect(opened[0]?.closed).toBe(true);
		// Its end is no news to Otto.
		opened[0]?.events.end("exited (0)");
		expect(ofSession(socket)).toEqual([]);
		socket.receive({ type: "env_open", token: "f".repeat(32) });
		expect(opened[1]?.closed).toBe(false);
		socket.drop();
		expect(opened[1]?.closed).toBe(true);
	});

	it("ends the daemon when the bridge stops, and when the link is dropped for no pong", async () => {
		vi.useFakeTimers();
		cleanup.push(() => vi.useRealTimers());
		const { offered, opened } = playedLaptop();
		const silent = start(offered).last;
		silent.open();
		silent.receive(welcome);
		silent.receive({ type: "env_open", token: TOKEN });
		// The close goes unanswered too: the daemon ends without waiting for it.
		silent.answersClose = false;
		await vi.advanceTimersByTimeAsync(30_000 + 10_000);
		expect(silent.closedWith).toBe(4001);
		expect(opened[0]?.closed).toBe(true);

		const socket = start(offered).last;
		socket.open();
		socket.receive(welcome);
		socket.receive({ type: "env_open", token: TOKEN });
		expect(opened[1]?.closed).toBe(false);
		cleanup.pop()?.();
		expect(opened[1]?.closed).toBe(true);
	});

	it("refuses the laptop tools when the directory's path holds a secret, so no write lands in a redacted one", () => {
		const { offered, opened } = playedLaptop();
		const secret = "fct_path-secret-0123456789";
		const redactor = new Redactor();
		redactor.add(secret);
		const logged: string[] = [];
		const laptopThere = { ...offered, cwd: `/work/${secret}/project` };
		const socket = start(laptopThere, (line) => void logged.push(line), redactor.redact).last;
		socket.open();
		socket.receive(welcome);
		socket.receive({ type: "env_open", token: TOKEN });
		socket.receive(envFrame(TOKEN, new Uint8Array([1])).buffer);
		// No daemon runs, so nothing can be written anywhere, and Otto never gets a path that names another directory.
		expect(opened).toEqual([]);
		expect(ofSession(socket)[0]).toEqual({
			type: "env_end",
			token: TOKEN,
			reason: expect.stringContaining("holds one of the bridge's secrets"),
		});
		expect(socket.messages()).toContainEqual({ type: "project", cwd: "/" });
		// Nor a command: Otto couldn't check where it would run.
		const run = { type: "run", requestId: crypto.randomUUID(), action: "command", params: { command: "ls" } } as const;
		socket.receive({ ...run, deadline: Date.now() + 60_000 });
		expect(socket.messages()).toContainEqual({
			type: "result",
			requestId: run.requestId,
			result: {
				ok: false,
				failure: { kind: "refused", reason: expect.stringContaining("holds one of the bridge's secrets") },
			},
		});
		expect(socket.sent.join("\n")).not.toMatch(/redacted|fct_path/);
		expect(logged.filter((line) => line.includes("holds one of the bridge's secrets"))).toHaveLength(1);
	});

	it("links on a machine with no daemon, says why once, and ends each session at once with that reason", () => {
		const logged: string[] = [];
		const log = (line: string) => void logged.push(line);
		const offered = laptop({
			cwd: "/project",
			log,
			mask: noMask,
			locate: () => {
				throw new Error("No pi-env daemon for sunos");
			},
		});
		const socket = start(offered, log).last;
		socket.open();
		socket.receive(welcome);
		socket.receive({ type: "env_open", token: TOKEN });
		expect(ofSession(socket)).toEqual([
			{ type: "env_end", token: TOKEN, reason: expect.stringContaining("No pi-env daemon for sunos") },
		]);
		expect(logged.filter((line) => line.includes("No pi-env daemon for sunos"))).toHaveLength(1);
		expect(socket.closedWith).toBeUndefined();
	});

	it("serves pi-env from this machine's own daemon, in its directory, without the bridge's secrets", async () => {
		const cwd = dir();
		writeFileSync(join(cwd, "notes.md"), "from the laptop");
		const locate = vi.fn(localDaemon);
		const env = {
			...process.env,
			OTTO_FACTORY_TOKEN: "t",
			OTTO_ACCESS_CLIENT_ID: "i",
			OTTO_ACCESS_CLIENT_SECRET: "s",
			OTTO_KEPT: "kept",
		};
		const socket = start(laptop({ cwd, log: () => {}, mask: noMask, env, locate })).last;
		socket.open();
		socket.receive(welcome);
		const remote = remoteEnv(socket, cwd);
		expect(await remote.readTextFile("notes.md", context)).toMatchObject({ ok: true, value: "from the laptop" });
		const command =
			'pwd; echo "[$OTTO_FACTORY_TOKEN$OTTO_ACCESS_CLIENT_ID$OTTO_ACCESS_CLIENT_SECRET][$OTTO_KEPT]" > env.txt';
		expect(await remote.exec(command, undefined, context)).toMatchObject({ ok: true });
		expect(await remote.readTextFile("env.txt", context)).toMatchObject({ ok: true, value: "[][kept]\n" });
		expect(locate).toHaveBeenCalledTimes(1);
	});

	it("masks the bridge's secrets in what the real daemon reads, lists and prints, and nothing else", async () => {
		const secret = "fct_daemon-secret-0123456789";
		const stars = "*".repeat(secret.length);
		const redactor = new Redactor();
		redactor.add(secret);
		const cwd = dir();
		writeFileSync(join(cwd, "config.env"), `A=1\nTOKEN=${secret}\nB=2\n`);
		writeFileSync(join(cwd, `${secret}.txt`), "");
		// Over one message's 64 KiB, every byte value in it.
		const binary = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 256);
		writeFileSync(join(cwd, "data.bin"), binary);
		const socket = start(laptop({ cwd, log: () => {}, mask: redactor.mask }), undefined, redactor.redact).last;
		socket.open();
		socket.receive(welcome);
		const remote = remoteEnv(socket, cwd);

		const text = await remote.readTextFile("config.env", context);
		expect(text).toMatchObject({ ok: true, value: `A=1\nTOKEN=${stars}\nB=2\n` });
		const names = [`${stars}.txt`, "config.env", "data.bin"];
		const listed = await remote.listDir(".", context);
		expect(listed.ok && listed.value.map(({ name }) => name).sort()).toEqual(names);
		const tree = await remote.listFiles(".", undefined, context);
		expect(tree.ok && tree.value.entries.map(({ path }) => path).sort()).toEqual(names);

		const output: string[] = [];
		const onOutput = (chunk: string) => void output.push(chunk);
		expect(await remote.exec("cat config.env", { onOutput }, context)).toMatchObject({ ok: true });
		expect(output.join("")).toBe(`A=1\nTOKEN=${stars}\nB=2\n`);

		const read = await remote.readBinaryFile("data.bin", context);
		expect(read.ok && Buffer.from(read.value).equals(binary)).toBe(true);
		expect(await remote.fileInfo("data.bin", context)).toMatchObject({ ok: true, value: { size: binary.length } });
	});

	it.skipIf(process.platform === "win32")("refuses a write under ~ when the home's path holds a secret", async () => {
		const secret = "fct_home-secret-0123456789";
		const redactor = new Redactor();
		redactor.add(secret);
		const [cwd, parent] = [dir(), dir()];
		const home = join(parent, secret);
		mkdirSync(home);
		const env = { ...process.env, HOME: home };
		const socket = start(laptop({ cwd, log: () => {}, mask: redactor.mask, env }), undefined, redactor.redact).last;
		socket.open();
		socket.receive(welcome);
		const written = await remoteEnv(socket, cwd).writeFile("~/notes.txt", "x", context);
		expect(written).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("holds one of the bridge's secrets") },
		});
		// Neither there nor in a directory named by the mask.
		expect(readdirSync(parent)).toEqual([secret]);
		expect(readdirSync(home)).toEqual([]);
	});

	it("redacts a secret in the daemon's stderr", () => {
		const secret = "fct_stderr-secret-0123456789";
		const redactor = new Redactor();
		redactor.add(secret);
		const { offered, opened } = playedLaptop();
		const socket = start(offered, undefined, redactor.redact).last;
		socket.open();
		socket.receive(welcome);
		socket.receive({ type: "env_open", token: TOKEN });
		opened[0]?.events.log(`can't open ${secret}`);
		expect(ofSession(socket)).toEqual([{ type: "env_log", token: TOKEN, text: "can't open [redacted]" }]);
	});

	it.skipIf(process.platform === "win32")(
		"stops a daemon whose output isn't pi-env's, sending none of it",
		async () => {
			const binary = join(dir(), "daemon.sh");
			writeFileSync(binary, `#!/bin/sh\nprintf 'PI-ENV %s\\n' "$3"\nsleep 0.2\necho not a frame\nexec sleep 60\n`);
			chmodSync(binary, 0o755);
			const received: string[] = [];
			const reason = await new Promise<string>((end) => {
				const data = (bytes: Uint8Array) => void received.push(Buffer.from(bytes).toString());
				const offered = laptop({ cwd: dir(), log: () => {}, mask: noMask, locate: () => binary });
				offered.open(TOKEN, { data, log: () => {}, end });
			});
			expect(reason).toContain("can't read");
			expect(received).toEqual([`PI-ENV ${TOKEN}\n`]);
		},
	);
});
