import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { commandOf, OUTPUT_LIMIT, runCommand, withoutSecrets } from "../src/command.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "otto-cmd-")));
const later = (ms = 60_000) => Date.now() + ms;

describe("runCommand", () => {
	it("runs with bash -c in its directory, and gives the exit code and combined output", async () => {
		const cwd = dir();
		const { result } = runCommand("pwd; echo out; echo err >&2; exit 3", later(), { cwd });
		expect(await result).toEqual({ ok: true, data: { exitCode: 3, output: `${cwd}\nout\nerr\n` } });
	});

	it("keeps only the tail of a long output, redacted before it is cut", async () => {
		const secret = "fct_secret-token-0123456789";
		const { result } = runCommand(`for i in $(seq 1 5000); do echo "line $i ${secret}"; done`, later(), {
			cwd: dir(),
			redact: (text) => text.replaceAll(secret, "[redacted]"),
		});
		const got = await result;
		if (!got.ok || !("output" in got.data)) throw new Error("expected output");
		expect(got.data.output.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
		expect(got.data.output).toContain("line 5000 [redacted]");
		expect(got.data.output).not.toContain("line 1 ");
		expect(got.data.output).not.toContain("secret-token");
	});

	it("doesn't hand the bridge's secrets to the command", async () => {
		const { result } = runCommand('echo "[$OTTO_FACTORY_TOKEN][$OTTO_ACCESS_CLIENT_SECRET]"', later(), {
			cwd: dir(),
			env: { ...process.env, OTTO_FACTORY_TOKEN: "t", OTTO_ACCESS_CLIENT_SECRET: "s" },
		});
		expect(await result).toMatchObject({ ok: true, data: { output: "[][]\n" } });
	});

	it("drops the bridge's secrets from an environment whatever their names' case, as Windows reads them", () => {
		const env = {
			OTTO_FACTORY_TOKEN: "t",
			otto_factory_token: "t",
			Otto_Access_Client_Id: "i",
			otto_access_CLIENT_SECRET: "s",
			Path: "/bin",
			OTTO_HOME: "/home/otto",
		};
		expect(withoutSecrets(env)).toEqual({ Path: "/bin", OTTO_HOME: "/home/otto" });
	});

	it("stops the command and its children on cancel", async () => {
		const cwd = dir();
		const marker = join(cwd, "child-survived");
		const running = runCommand(`(sleep 1.5; touch ${marker}) & sleep 30`, later(), { cwd });
		await new Promise((resolve) => setTimeout(resolve, 200));
		running.cancel();
		expect(await running.result).toEqual({ ok: false, failure: { kind: "interrupted", detail: "Otto cancelled it" } });
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(existsSync(marker)).toBe(false);
	});

	it("stops a background child on cancel after the shell itself exited", async () => {
		const cwd = dir();
		const marker = join(cwd, "child-survived");
		const started = join(cwd, "started");
		// The shell exits at once; its child keeps the output open and would write the marker.
		const running = runCommand(`(touch ${started}; sleep 0.6; touch ${marker}) & exit 0`, later(), { cwd });
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 3_000, interval: 20 });
		await new Promise((resolve) => setTimeout(resolve, 150));
		running.cancel();
		expect(await running.result).toEqual({ ok: false, failure: { kind: "interrupted", detail: "Otto cancelled it" } });
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(existsSync(marker)).toBe(false);
	});

	it("stops the command and its children when the bridge goes away", async () => {
		const cwd = dir();
		const marker = join(cwd, "child-survived");
		const started = join(cwd, "started");
		const script = join(cwd, "bridge.mjs");
		const commandModule = new URL("../src/command.ts", import.meta.url).href;
		writeFileSync(
			script,
			`import { runCommand } from ${JSON.stringify(commandModule)};\n` +
				`runCommand(${JSON.stringify(`touch ${started}; (sleep 1.5; touch ${marker}) & sleep 30`)}, Date.now() + 60000, { cwd: ${JSON.stringify(cwd)} });\n`,
		);
		const bridge = spawn(process.execPath, [script], { stdio: "ignore" });
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000, interval: 20 });
		bridge.kill("SIGKILL");
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(existsSync(marker)).toBe(false);
	});

	it("stops the command and its children when a terminal hangup takes the bridge's process group", async () => {
		const cwd = dir();
		const marker = join(cwd, "child-survived");
		const started = join(cwd, "started");
		const script = join(cwd, "bridge.mjs");
		const commandModule = new URL("../src/command.ts", import.meta.url).href;
		writeFileSync(
			script,
			`import { runCommand } from ${JSON.stringify(commandModule)};\n` +
				`runCommand(${JSON.stringify(`touch ${started}; (sleep 1.5; touch ${marker}) & sleep 30`)}, Date.now() + 60000, { cwd: ${JSON.stringify(cwd)} });\n`,
		);
		// The bridge leads its own process group, as a shell's foreground job does.
		const bridge = spawn(process.execPath, [script], { stdio: "ignore", detached: true });
		const exited = new Promise((resolve) => bridge.once("exit", resolve));
		await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000, interval: 20 });
		process.kill(-(bridge.pid ?? 0), "SIGHUP");
		await exited;
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(existsSync(marker)).toBe(false);
	});

	it("drains all its output before it reports the end, even to a consumer that reads late", async () => {
		const supervisor = fileURLToPath(new URL("../src/command-supervisor.ts", import.meta.url));
		// Far more than a pipe holds, then a final marker.
		const child = spawn(
			process.execPath,
			[supervisor, String(later()), "head -c 2000000 /dev/zero | tr '\\0' x; echo; echo FINAL-MARKER"],
			{ cwd: dir(), stdio: ["ignore", "pipe", "ignore", "ipc"] },
		);
		const messages: unknown[] = [];
		child.on("message", (message) => messages.push(message));
		child.stdout?.pause();
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		let output = "";
		child.stdout?.on("data", (chunk) => (output += chunk));
		child.stdout?.resume();
		await new Promise((resolve) => child.once("close", resolve));
		expect(output.length).toBe(2_000_000 + "\nFINAL-MARKER\n".length);
		expect(output.endsWith("\nFINAL-MARKER\n")).toBe(true);
		expect(messages).toEqual([{ kind: "done", exitCode: 0 }]);
	});

	it("stops the command and its children at its deadline", async () => {
		const cwd = dir();
		const marker = join(cwd, "child-survived");
		const started = Date.now();
		const running = runCommand(`(sleep 1.5; touch ${marker}) & sleep 30`, Date.now() + 300, { cwd });
		expect(await running.result).toEqual({
			ok: false,
			failure: { kind: "interrupted", detail: "it was stopped at its deadline" },
		});
		expect(Date.now() - started).toBeLessThan(5_000);
		await vi.waitFor(() => new Promise((resolve) => setTimeout(resolve, 1_800)), { timeout: 3_000 });
		expect(existsSync(marker)).toBe(false);
	});
});

describe("commandOf", () => {
	it("takes exactly one non-empty command", () => {
		expect(commandOf({ command: "ls" })).toBe("ls");
		expect(commandOf({ command: " " })).toBeUndefined();
		expect(commandOf({ command: "ls", cwd: "/" })).toBeUndefined();
		expect(commandOf("ls")).toBeUndefined();
		expect(commandOf(null)).toBeUndefined();
	});
});
