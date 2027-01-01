// End to end on a real workerd: `wrangler dev` hosts Otto (with a scripted model), `otto link` dials it, `otto say`
// talks through the link. Stops workerd hard midway, and waits for Otto to hibernate.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { type BridgePrincipal, OttoView } from "@otto/factory-bridge/v1";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { screen } from "../../factory-bridge/src/tui/screen.ts";
import { cli, config, freePort, idleAlarm, root, sleep, start, wranglerBin } from "./processes.ts";

/** `wrangler dev` with the test Worker on `port`, persisting to `state`; `extra` adds arguments (such as `--var`). */
async function startWrangler(port: number, state: string, extra: string[] = []) {
	const inspector = await freePort();
	const host = start({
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
		].concat(["--persist-to", state, "--show-interactive-dev-session=false", ...extra]),
		env: {},
	});
	try {
		await host.until("Ready on");
	} catch (error) {
		host.kill();
		throw error;
	}
	return host;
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
		host = await startWrangler(port, state);
		children.push(host);
	};
	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			instance: string;
			alarm: number | null;
			bridges: number;
			bridgeIds: string[];
			chords: number;
			lastModelRequest: { sections: Record<string, string>; message: string | null };
		};
	/** A Chord client on the object's `/chord` endpoint, as the TUI's bridge or the phone links, holding the Conversation. */
	const chordClient = async () => {
		const client = createHost<OttoPrincipal>({ onError: (error) => console.error("chord client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		const lines = () => conversation.entries.value.map((line) => `${line.who}: ${line.text}`);
		return {
			conversation,
			lines,
			async until(line: string, timeoutMs = 10_000) {
				const deadline = Date.now() + timeoutMs;
				while (!lines().includes(line)) {
					if (Date.now() > deadline) throw new Error(`never saw ${JSON.stringify(line)} in:\n${lines().join("\n")}`);
					await sleep(50);
				}
			},
			async close() {
				conversation.release();
				await client.close(BACKGROUND_CONTEXT);
			},
		};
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
		expect(before).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		await sleep(20_000);
		const after = await debug();
		// A new instance on the same socket: the object hibernated, so no timer was left pending.
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: idleAlarm() });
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

	it("serves the Conversation over Chord, with the lines `otto say` said", async () => {
		const chord = await chordClient();
		try {
			await chord.until(`owner: still there?`);
			await chord.until(`otto: heard "still there?" (line 3)`);
			expect(chord.lines()).toContain("owner: hello");
			expect((await debug()).chords).toBe(1);
		} finally {
			await chord.close();
		}
	});

	it("answers a line said over Chord as it streams, in the Conversation `otto say` continues", async () => {
		const chord = await chordClient();
		try {
			const answers: string[] = [];
			const watch = await chord.conversation.answer.watch(BACKGROUND_CONTEXT);
			watch.start(async (call) => {
				if (call.kind === "value" && call.value) answers.push(call.value);
			});
			await chord.conversation.say({ text: "said over chord" }, BACKGROUND_CONTEXT);
			const full = 'heard "said over chord" (line 4)';
			await chord.until(`otto: ${full}`);
			await watch.stop();
			// The answer grew on the client before it was complete.
			// At least two successively longer proper prefixes arrived before the finished answer.
			const partials = answers.filter((answer) => answer !== full);
			expect(partials.length).toBeGreaterThanOrEqual(2);
			for (const [i, partial] of partials.entries()) {
				expect(full.startsWith(partial)).toBe(true);
				if (i > 0) expect(partial.length).toBeGreaterThan(partials[i - 1]?.length ?? 0);
			}

			// `otto say` continues the same Conversation, and the linked client sees its line without relinking.
			expect((await otto("say", "after chord")).stdout).toBe('heard "after chord" (line 5)\n');
			await chord.until('otto: heard "after chord" (line 5)');
		} finally {
			await chord.close();
		}
	});

	it("serves each line with the time it was recorded, the same on a later link", async () => {
		const before = Date.now();
		const chord = await chordClient();
		const entries = () => chord.conversation.entries.value;
		let seen: ReturnType<typeof entries>;
		try {
			await chord.conversation.say({ text: "/needs", waitForAnswer: true }, BACKGROUND_CONTEXT);
			await chord.until("otto: No Needs you is open.");
			seen = entries();
		} finally {
			await chord.close();
		}
		// The owner's lines and the model's answers from the tests before, then the command and its reply.
		expect(seen.length).toBeGreaterThan(2);
		for (const { at } of seen) expect(at).toBeLessThanOrEqual(Date.now());
		expect(seen[0]?.at).toBeLessThan(before);
		const [line, reply] = seen.slice(-2);
		expect(line).toMatchObject({ who: "owner", text: "/needs" });
		expect(line?.at).toBeGreaterThanOrEqual(before);
		expect(reply?.at).toBe(line?.at);
		const later = await chordClient();
		try {
			// Otto's answers show once their reads are looked up, just after the link binds.
			await expect.poll(() => later.conversation.entries.value, { timeout: 10_000 }).toEqual(seen);
		} finally {
			await later.close();
		}
	});

	it("hibernates once the Chord link closes, with the bridge still linked", async () => {
		const linkedTimes = () => bridge.output().split("linked to Otto at").length - 1;
		const chord = await chordClient();
		await chord.until('otto: heard "after chord" (line 5)');
		const open = await debug();
		expect(open).toMatchObject({ chords: 1, bridges: 1 });
		const linked = linkedTimes();
		await chord.close();
		await sleep(1_000);
		const before = await debug();
		expect(before).toMatchObject({ chords: 0, bridges: 1 });
		await sleep(20_000);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ chords: 0, bridges: 1, alarm: idleAlarm() });
		// The bridge's own socket stayed open throughout: the same connection, and the bridge never linked again.
		expect(after.bridgeIds).toEqual(open.bridgeIds);
		expect(linkedTimes()).toBe(linked);
	});

	it("refuses `otto tui` on a Node older than 26.5.1, without linking", async () => {
		const [major = 0, minor = 0, patch = 0] = process.versions.node.split(".").map(Number);
		if (major > 26 || (major === 26 && (minor > 5 || (minor === 5 && patch >= 1)))) return; // this Node runs the TUI
		const failed = await otto("tui").then(
			() => undefined,
			(error: { code: number; stderr: string }) => error,
		);
		expect(failed?.code).toBe(1);
		expect(failed?.stderr).toContain(`needs Node 26.5.1 or later`);
		expect(failed?.stderr).toContain(`this is Node ${process.versions.node}`);
		expect((await debug()).chords).toBe(0);

		// The gate wins over the Unix socket's path limit, which `otto tui` doesn't use.
		const longHome = join(tmpdir(), "otto-".padEnd(120, "x"));
		const gated = await promisify(execFile)(process.execPath, [cli, "tui"], {
			cwd: root,
			env: { ...process.env, ...env, OTTO_HOME: longHome },
		}).then(
			() => undefined,
			(error: { code: number; stderr: string }) => error,
		);
		expect(gated?.code).toBe(1);
		expect(gated?.stderr).toContain(`needs Node 26.5.1 or later`);
		expect(gated?.stderr).not.toContain("socket path");
	});

	it("prints the error and exits when `otto tui` can't link to Otto, leaving nothing behind", async () => {
		// `--serve` runs on this Node; an `ftp:` OTTO_URL is refused before anything listens or dials.
		const tui = start({
			name: "otto tui --serve (ftp)",
			args: [cli, "tui", "--serve"],
			env: { ...env, OTTO_URL: `ftp://127.0.0.1:${port}/bridge` },
		});
		children.push(tui);
		const code = await new Promise<number | null>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`otto tui kept running:\n${tui.output()}`)), 15_000);
			tui.child.once("exit", (exitCode) => {
				clearTimeout(timer);
				resolve(exitCode);
			});
		});
		expect(code).toBe(1);
		expect(tui.output()).toContain("must start with wss://");
		expect(tui.output()).not.toContain("serving the TUI");
		expect((await debug()).chords).toBe(0);
	});

	it("serves the Conversation to the TUI through `otto tui`, linked to Otto only while it runs", async () => {
		// `--serve` is `otto tui` without Chord's launcher, which needs Node 26: a Chord client with the owner token on the
		// bridge's `/chord` is what the launcher relays for its sandbox.
		const tui = start({ name: "otto tui --serve", args: [cli, "tui", "--serve"], env });
		children.push(tui);
		await tui.until("serving the TUI at");
		const [, url = "", tokenFile = ""] = /serving the TUI at (\S+) \(owner token: (\S+)\)/.exec(tui.output()) ?? [];
		expect((await debug()).chords).toBe(1);

		const client = createHost<BridgePrincipal>({ onError: (error) => console.error("tui client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const token = readFileSync(tokenFile, "utf8").trim();
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
			headers: { authorization: `Bearer ${token}` },
		} as unknown as string[]);
		client.connect(webSocketLink(socket as never), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
		const view = await client.get(OttoView, {}, BACKGROUND_CONTEXT);
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		const until = async (line: string) => {
			const deadline = Date.now() + 10_000;
			while (!lines().includes(line)) {
				if (Date.now() > deadline) throw new Error(`never saw ${JSON.stringify(line)} in:\n${lines().join("\n")}`);
				await sleep(50);
			}
		};
		try {
			// The lines said earlier through `otto say`, with their answers.
			await until('otto: heard "hello" (line 1)');
			await until('otto: heard "after chord" (line 5)');

			// A line typed in the TUI is answered, the answer growing on the TUI's side until complete.
			const answers: string[] = [];
			const watch = await view.answer.watch(BACKGROUND_CONTEXT);
			watch.start(async (call) => {
				if (call.kind === "value" && call.value) answers.push(call.value);
			});
			await view.say({ text: "typed in the tui" }, BACKGROUND_CONTEXT);
			const full = 'heard "typed in the tui" (line 6)';
			await until(`otto: ${full}`);
			await watch.stop();
			const partials = answers.filter((answer) => answer !== full);
			expect(partials.length).toBeGreaterThanOrEqual(2);
			for (const partial of partials) expect(full.startsWith(partial)).toBe(true);

			// `otto say` while the TUI is open: it counts the TUI's line, and shows in the TUI.
			expect((await otto("say", "while the tui is open")).stdout).toBe('heard "while the tui is open" (line 7)\n');
			await until('otto: heard "while the tui is open" (line 7)');
		} finally {
			view.release();
			await client.close(BACKGROUND_CONTEXT);
		}

		// The TUI ends: the command closes its Chord link and exits, and Otto hibernates.
		const exited = new Promise<number | null>((resolve) => tui.child.once("exit", (code) => resolve(code)));
		tui.kill("SIGINT");
		expect(await exited).toBe(0);
		await sleep(1_000);
		const before = await debug();
		expect(before).toMatchObject({ chords: 0, bridges: 1 });
		await sleep(20_000);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ chords: 0, alarm: idleAlarm() });
	});

	it("shows in the TUI when Otto can't be reached, and is live again once Otto is back", async () => {
		// Otto is down when `otto tui` starts: it opens anyway, and says Otto can't be reached.
		host.kill();
		await host.child.exitCode;
		await bridge.until("Otto can't be reached");
		const tui = start({ name: "otto tui --serve (reach)", args: [cli, "tui", "--serve"], env });
		children.push(tui);
		await tui.until("serving the TUI at");
		const [, url = "", tokenFile = ""] = /serving the TUI at (\S+) \(owner token: (\S+)\)/.exec(tui.output()) ?? [];
		const client = createHost<BridgePrincipal>({ onError: (error) => console.error("tui client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const token = readFileSync(tokenFile, "utf8").trim();
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
			headers: { authorization: `Bearer ${token}` },
		} as unknown as string[]);
		client.connect(webSocketLink(socket as never), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
		const view = await client.get(OttoView, {}, BACKGROUND_CONTEXT);
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		const until = async <T>(read: () => T, check: (value: T) => boolean, timeoutMs = 30_000) => {
			const deadline = Date.now() + timeoutMs;
			while (!check(read())) {
				if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(read())}`);
				await sleep(50);
			}
			return read();
		};
		try {
			await until(
				() => view.reach.value.state,
				(state) => state === "down",
			);
			await expect(view.say({ text: "anyone?" }, BACKGROUND_CONTEXT)).rejects.toThrow(/Otto can't be reached/);

			// Otto comes up: the TUI goes live without restarting the command.
			await startHost();
			await until(
				() => view.reach.value.state,
				(state) => state === "up",
			);
			await until(lines, (seen) => seen.includes('otto: heard "while the tui is open" (line 7)'));
			expect(lines()).not.toContain("owner: anyone?");

			// Otto stops while the TUI is open: it says since when, keeping the last lines but not as live.
			const stoppedAt = Date.now();
			host.kill();
			await host.child.exitCode;
			const down = await until(
				() => view.reach.value,
				(reach) => reach.state === "down",
			);
			expect(down.since).toBeGreaterThanOrEqual(stoppedAt);
			expect(view.state.value.kind).toBe("live");
			expect(lines()).toContain('otto: heard "while the tui is open" (line 7)');
			// `otto say` meanwhile waits in the bridge's journal.
			await bridge.until("Otto can't be reached");
			const meanwhile = otto("say", "said while you were away");

			// Otto is back: live again, with the line said meanwhile once answered.
			await startHost();
			await until(
				() => view.reach.value.state,
				(state) => state === "up",
			);
			expect((await meanwhile).stdout).toBe('heard "said while you were away" (line 8)\n');
			await until(lines, (seen) => seen.includes('otto: heard "said while you were away" (line 8)'));
			await view.say({ text: "back in the tui" }, BACKGROUND_CONTEXT);
			await until(lines, (seen) => seen.includes('otto: heard "back in the tui" (line 9)'));
		} finally {
			view.release();
			await client.close(BACKGROUND_CONTEXT);
		}

		// The TUI ends: the command stops dialing, closes its link and exits.
		const exited = new Promise<number | null>((resolve) => tui.child.once("exit", (code) => resolve(code)));
		tui.kill("SIGINT");
		expect(await exited).toBe(0);
		await sleep(1_000);
		expect((await debug()).chords).toBe(0);
	}, 120_000);

	it("shows and changes its Character with `/character`, and tells the model from the next line on", async () => {
		const say = async (text: string) => (await otto("say", text)).stdout;
		const sections = async () => {
			expect(await say("how are you?")).toMatch(/^heard "how are you\?"/);
			return (await debug()).lastModelRequest.sections;
		};
		expect(await say("/character")).toBe(
			"Name: Otto\nDescription: none\nHumor: 50 (band 40–59)\nHonesty: 50 (band 40–59)\nInitiative: 50 (band 40–59)\n",
		);
		const before = await sections();
		expect(before.otto).toContain("You are Otto,");
		expect(before.character).toContain("Humor: moderate.");

		expect(await say("/character humor 90")).toBe("Dial set. Humor: 90 (band 80–100)\n");
		await say("/character name Ada");
		await say("/character description Dry, like a ship's engineer.");
		expect(await say("/character humor 101")).toMatch(/^Usage: .* Nothing changed\.\n$/);
		expect(await say("/character name ")).toMatch(/^Usage: .* Nothing changed\.\n$/);
		expect(await say("/character")).toBe(
			"Name: Ada\nDescription: Dry, like a ship's engineer.\nHumor: 90 (band 80–100)\nHonesty: 50 (band 40–59)\n" +
				"Initiative: 50 (band 40–59)\n",
		);
		const after = await sections();
		expect(after.otto).toContain("You are Ada,");
		expect(after.character).toContain('in their words: "Dry, like a ship\'s engineer."');
		expect(after.character).toContain("Humor: very high.");
		expect(after.character).not.toContain("Humor: moderate.");
	});

	it("shows Otto's name in the TUI's header and on its lines, and a rename while it is open", async () => {
		await otto("say", "/character name Ada");
		const tui = start({ name: "otto tui --serve (name)", args: [cli, "tui", "--serve"], env });
		children.push(tui);
		await tui.until("serving the TUI at");
		const [, url = "", tokenFile = ""] = /serving the TUI at (\S+) \(owner token: (\S+)\)/.exec(tui.output()) ?? [];
		const client = createHost<BridgePrincipal>({ onError: (error) => console.error("tui client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const token = readFileSync(tokenFile, "utf8").trim();
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
			headers: { authorization: `Bearer ${token}` },
		} as unknown as string[]);
		client.connect(webSocketLink(socket as never), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
		const view = await client.get(OttoView, {}, BACKGROUND_CONTEXT);
		// What the terminal draws for this view (the terminal itself needs Node 26.5.1).
		const drawn = () =>
			screen(
				{
					input: "",
					live: true,
					entries: view.entries.value,
					answering: view.answering.value,
					answer: view.answer.value,
					reach: view.reach.value,
					name: view.name.value,
				},
				{ columns: 80, rows: 40 },
			);
		const shows = async (name: string) => {
			const deadline = Date.now() + 15_000;
			for (;;) {
				const rows = drawn();
				if (rows[0] === name && rows.some((row) => row.startsWith(`${name} `))) return rows;
				if (Date.now() > deadline) throw new Error(`never named ${name} in:\n${rows.join("\n")}`);
				await sleep(50);
			}
		};
		try {
			await shows("Ada");
			await otto("say", "/character name Grace");
			const rows = await shows("Grace");
			expect(rows.some((row) => /^(Ada|otto) /.test(row))).toBe(false);
		} finally {
			view.release();
			await client.close(BACKGROUND_CONTEXT);
			tui.kill("SIGINT");
		}
	});
});
