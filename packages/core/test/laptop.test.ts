// The laptop tools: Otto's scripted calls through `BridgeLink` to this machine's real pi-env daemon, in a temp directory.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { localDaemon } from "@earendil-works/pi-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type LaptopPort, NO_LAPTOP } from "../src/laptop.ts";
import { BridgeLink, type BridgePeer } from "../src/link.ts";
import { Otto } from "../src/otto.ts";
import { encode, envFrame, type OttoMessage, parseEnvFrame, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels, type ScriptedToolCall, SECOND_OPINION_MODEL } from "../src/testing.ts";

/** `<tool> <arguments as JSON>` makes the model call that tool. */
const TOOLS: ScriptedToolCall[] = ["read", "write", "edit", "bash", "list_files"].map((tool) => ({
	line: new RegExp(`^${tool} \\{`),
	tool,
	args: (line) => JSON.parse(line.slice(tool.length + 1)),
}));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** Otto and a small bridge: each session it opens is a real daemon in `cwd`, unless `refuse` says why it can't be. */
async function openOtto(
	options: { linked?: boolean; refuse?: string; idleMs?: number; startCall?: LaptopPort["startCall"] } = {},
) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "otto-laptop-")));
	const linked = options.linked ?? true;
	const sent: OttoMessage[] = [];
	const requests: TranscriptContext[] = [];
	const daemons = new Map<string, ReturnType<typeof spawn>>();
	const bridge: BridgePeer = {
		welcomed: true,
		welcome: () => {},
		reportFactory: () => {},
		reportProject: () => {},
		close: () => {},
	};
	const start = (token: string) => {
		const end = (reason: string) => void link.receive(encode({ type: "env_end", token, reason }), bridge);
		if (options.refuse !== undefined) return end(options.refuse);
		const child = spawn(localDaemon(), ["serve", "--token", token], { cwd, stdio: "pipe" });
		daemons.set(token, child);
		child.stdout.on("data", (chunk: Buffer) => void link.receive(envFrame(token, chunk).buffer, bridge));
		child.once("close", (code) => end(`exited (${code})`));
	};
	let link!: BridgeLink;
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({ toolCalls: TOOLS, requests }),
		model: ECHO_MODEL,
		secondOpinion: SECOND_OPINION_MODEL,
		wakeHost: async () => {},
		...(options.idleMs === undefined ? {} : { laptopIdleMs: () => options.idleMs as number }),
		laptop: {
			project: () => link.project(),
			openSession: (token, events) => link.openSession(token, events),
			...(options.startCall === undefined ? {} : { startCall: options.startCall }),
		},
	});
	cleanup.push(
		() => otto.close(),
		() => {
			for (const child of daemons.values()) child.stdin?.end();
		},
	);
	link = new BridgeLink(
		otto,
		(message) => {
			sent.push(message);
			if (message.type === "env_open") start(message.token);
			if (message.type === "env_close") daemons.get(message.token)?.stdin?.end();
		},
		{
			linked: () => linked,
			project: () => cwd,
			sendBytes: (data) => {
				const frame = parseEnvFrame(data.buffer);
				return frame !== undefined && daemons.get(frame.token)?.stdin?.write(frame.bytes) !== undefined;
			},
		},
	);
	let says = 0;
	const call = async (tool: string, args: object) => {
		const outcome = await otto.say({ sayId: toSayId(`s${says++}`), text: `${tool} ${JSON.stringify(args)}` });
		if (outcome.kind !== "answer") throw new Error(`no answer: ${JSON.stringify(outcome)}`);
		return outcome.text;
	};
	const opened = () => sent.filter((message) => message.type === "env_open").length;
	/** The link drops: Otto's host sees the socket go, and the bridge ends its daemons. */
	const drop = () => {
		link.dropSessions();
		for (const child of daemons.values()) child.stdin?.end();
	};
	/** How many daemons run now. */
	const running = () => [...daemons.values()].filter((child) => child.exitCode === null).length;
	return { otto, cwd, call, requests, opened, link, bridge, sent, drop, running };
}

describe("Otto's laptop tools", () => {
	it("read, list, write and edit files in the project, over one session", async () => {
		const { cwd, call, opened } = await openOtto();
		writeFileSync(join(cwd, "notes.md"), "the plan is blue\n");
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "src", "a.ts"), "export {};\n");
		expect(opened()).toBe(0);
		expect(await call("read", { path: "notes.md" })).toContain("the plan is blue");
		expect((await call("list_files", {})).split("\n").sort()).toEqual(
			["list_files answered: notes.md", "src/", "src/a.ts"].sort(),
		);
		expect(await call("list_files", { path: "src" })).toBe("list_files answered: a.ts");
		expect(await call("list_files", { path: "nowhere" })).toContain("list_files failed");
		await call("write", { path: "new/file.txt", content: "fresh\n" });
		expect(readFileSync(join(cwd, "new/file.txt"), "utf8")).toBe("fresh\n");
		await call("edit", { path: "notes.md", edits: [{ oldText: "blue", newText: "green" }] });
		expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe("the plan is green\n");
		expect(opened()).toBe(1);
	});

	it("run a quick command in the project, with its output and exit code", async () => {
		const { cwd, call } = await openOtto();
		const passed = await call("bash", { command: "pwd" });
		expect(passed).toContain("bash answered");
		expect(passed).toContain(cwd);
		expect(passed).toContain("Command exited with code 0");
		const failed = await call("bash", { command: "echo oops >&2; exit 3" });
		expect(failed).toContain("oops");
		expect(failed).toMatch(/code 3/);
		expect(failed).not.toContain("code 0");
	});

	it("refuse a bash call over 60 s without running it, and stop a command at its timeout", async () => {
		const { cwd, call } = await openOtto();
		const refused = await call("bash", { command: "touch ran", timeout: 61 });
		expect(refused).toContain("bash failed");
		expect(refused).toContain("laptop_run");
		expect(existsSync(join(cwd, "ran"))).toBe(false);
		expect(await call("bash", { command: "touch ran", timeout: 0 })).toContain("didn't run");
		expect(existsSync(join(cwd, "ran"))).toBe(false);
		expect(await call("bash", { command: "sleep 2; touch survived", timeout: 0.5 })).toMatch(
			/bash failed: .*timed out/s,
		);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(existsSync(join(cwd, "survived"))).toBe(false);
	});

	it("stop a command after 30 s when the call names no timeout", async () => {
		const { call } = await openOtto();
		const started = Date.now();
		expect(await call("bash", { command: "sleep 45" })).toMatch(/bash failed: .*timed out/s);
		expect(Date.now() - started).toBeGreaterThan(29_000);
	}, 45_000);

	it("give a command's control characters visible, a sequence split over two chunks too", async () => {
		const { call } = await openOtto();
		const answer = await call("bash", {
			command: "printf 'a\\033'; sleep 0.5; printf '[31mred\\033]0;title\\007\\tb\\n'",
		});
		expect(answer).toContain("a^[[31mred^[]0;title^G\tb");
	});

	it("send long work to laptop_run in bash's description", async () => {
		const { call, requests } = await openOtto();
		await call("bash", { command: "true" });
		const bash = requests[0]?.messages
			.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
			.find(({ name }) => name === "bash");
		expect(bash?.description).toMatch(/quick/);
		expect(bash?.description).toMatch(/tests, builds .*laptop_run/);
	});

	it("fail at once with no bridge linked, naming it", async () => {
		const { call, opened } = await openOtto({ linked: false });
		const started = Date.now();
		for (const [tool, args] of [
			["read", { path: "notes.md" }],
			["write", { path: "a", content: "b" }],
			["edit", { path: "a", edits: [{ oldText: "b", newText: "c" }] }],
			["bash", { command: "true" }],
			["list_files", {}],
		] as const) {
			const text = await call(tool, args);
			expect(text).toContain(`${tool} failed`);
			expect(text).toContain("No factory bridge is connected");
		}
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(opened()).toBe(0);
		await expect(NO_LAPTOP.openSession("t", { data() {}, log() {}, end() {} })).rejects.toThrow("No factory bridge");
	});

	it("fail at once with the bridge's reason when the laptop has no daemon", async () => {
		const { call } = await openOtto({ refuse: "No pi-env daemon for sunos" });
		expect(await call("read", { path: "a" })).toContain("No pi-env daemon for sunos");
	});

	it("start a new session after the bridge linked again", async () => {
		const { call, opened, link, bridge } = await openOtto();
		await call("bash", { command: "true" });
		await link.receive(encode({ type: "hello", protocol: 7 }), bridge);
		expect(await call("bash", { command: "echo again" })).toContain("again");
		expect(opened()).toBe(2);
	});

	it("stop the daemon shortly after Otto goes idle, and start one again on the next call", async () => {
		const { call, running, opened, link, sent } = await openOtto({ idleMs: 300 });
		expect(running()).toBe(0);
		await call("bash", { command: "true" });
		expect(running()).toBe(1);
		await vi.waitFor(() => expect(running()).toBe(0), 5_000);
		expect(link.inSession()).toBe(false);
		expect(sent.filter((message) => message.type === "env_close")).toHaveLength(1);
		expect(await call("bash", { command: "echo back" })).toContain("back");
		expect(opened()).toBe(2);
	});

	it("keep the daemon while Otto works, longer than the idle time, and when work starts again before it", async () => {
		const { call, opened, running } = await openOtto({ idleMs: 700 });
		expect(await call("bash", { command: "sleep 1.5; echo done" })).toContain("done");
		for (let i = 0; i < 4; i++) {
			await new Promise((resolve) => setTimeout(resolve, 300));
			await call("bash", { command: "true" });
		}
		expect(opened()).toBe(1);
		expect(running()).toBe(1);
	});

	it("start only when the port lets them, and say when they ended, failed ones too", async () => {
		const steps: string[] = [];
		let admit = () => {};
		const admitted = new Promise<void>((resolve) => {
			admit = resolve;
		});
		const { call, opened } = await openOtto({
			startCall: async () => {
				steps.push("asked");
				await admitted;
				return () => void steps.push("ended");
			},
		});
		const answer = call("bash", { command: "echo let in" });
		await vi.waitFor(() => expect(steps).toEqual(["asked"]));
		expect(opened()).toBe(0);
		admit();
		expect(await answer).toContain("let in");
		expect(await call("read", { path: "missing" })).toContain("read failed");
		expect(steps).toEqual(["asked", "ended", "asked", "ended"]);
	});

	it("fail the command in flight when the link drops, which stops it, and work once linked again", async () => {
		const { cwd, call, drop } = await openOtto();
		const answer = call("bash", { command: "touch started; sleep 2; touch finished" });
		await vi.waitFor(() => expect(existsSync(join(cwd, "started"))).toBe(true), 5_000);
		const droppedAt = Date.now();
		drop();
		expect(await answer).toMatch(/bash failed: .*link to the laptop dropped/s);
		expect(Date.now() - droppedAt).toBeLessThan(1_500);
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(existsSync(join(cwd, "finished"))).toBe(false);
		expect(await call("bash", { command: "echo again" })).toContain("again");
	});

	it("take a session's bytes only from a welcomed bridge, and close a session Otto doesn't know", async () => {
		const { link, bridge, sent } = await openOtto();
		const token = "ab".repeat(16);
		await link.receive(envFrame(token, new Uint8Array([1])).buffer, { ...bridge, welcomed: false });
		expect(sent).toEqual([{ type: "refused", reason: "not welcomed: say hello first" }]);
		await link.receive(envFrame(token, new Uint8Array([1])).buffer, bridge);
		expect(sent.at(-1)).toEqual({ type: "env_close", token });
	});
});
