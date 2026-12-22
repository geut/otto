// End to end for Memory: a real workerd under `wrangler dev` hosts Otto (scripted model), the real `otto link` dials it.
// The owner tells Otto a Fact with `otto say`; the model's context is reset, workerd restarts on the same storage, and
// Otto's clock moves days ahead; then Otto recalls the Fact through Memory reads, and `/memory` shows it, without the
// model, past the daily budget, in the Conversation over Chord as the TUI and the phone see it.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const DAY_MS = 24 * 60 * 60_000;

describe("Otto's Memory, through `otto say`", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let env: Record<string, string>;
	let host: ReturnType<typeof start>;
	/** When the Fact was told, on Otto's clock. */
	let toldAt: number;

	const startHost = async () => {
		host = start({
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
				String(await freePort()),
				"--persist-to",
				state,
				"--show-interactive-dev-session=false",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};
	const otto = async (...args: string[]) =>
		(await promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }))
			.stdout;
	const debug = async (path: string) => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`);
		if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
		return response.json() as Promise<Record<string, unknown>>;
	};

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		env = { OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		await startHost();
		const bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
	});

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

	it("shows an empty Memory with /memory, without the model", async () => {
		const before = (await debug("/debug")).modelCalls;
		expect(await otto("say", "/memory")).toMatch(
			/^Otto's Memory, root Topic t0: 0 of 12 entries, \d+ tokens in each request to the model\.\n- nothing remembered yet\n$/,
		);
		expect((await debug("/debug")).modelCalls).toBe(before);
	});

	it("keeps a Fact the owner tells it", async () => {
		toldAt = (await debug("/debug")).clock as number;
		expect(await otto("say", "remember that the owner's coffee: The owner takes it black, no sugar.")).toMatch(
			/^memory_remember answered: Remembered Fact f1 under Topic t0\.\n$/,
		);
	});

	it("recalls it days later through Memory, after the model's context was reset and workerd restarted", async () => {
		const before = (await debug("/debug")).instance;
		expect(await debug("/debug/reset-context")).toEqual({ instance: before });
		const exited = new Promise((resolve) => host.child.once("exit", resolve));
		host.kill();
		await exited;
		await startHost();
		const later = toldAt + 3 * DAY_MS;
		const moved = await debug(`/debug/clock?at=${later}`);
		// A new object: it started again on the same storage.
		expect(moved.instance).not.toBe(before);
		const answer = await otto("say", "what do you remember about the owner's coffee?");
		expect(answer).toContain("memory_fact answered:");
		expect(answer).toContain('"The owner takes it black, no sugar."');
		// Told days before the recall, on Otto's clock.
		const told = /remembered (\S+), updated/.exec(answer)?.[1];
		expect(Date.parse(told ?? "")).toBeLessThan(later - 2 * DAY_MS);
		// Served by that new object, and the model's context held nothing said before the reset: the Fact came back only
		// through the Memory reads.
		const after = await debug("/debug");
		expect(after.instance).toBe(moved.instance);
		const transcript = after.firstModelTranscript as string[];
		expect(transcript[0]).toBe("what do you remember about the owner's coffee?");
		expect(transcript.join("\n")).not.toContain("remember that");
		expect(transcript.join("\n")).not.toContain("black, no sugar");
	});

	it("browses it with /memory: the root, the Fact with its times, and an unknown id's usage, past the budget", async () => {
		// Past any budget: the owner's commands are still answered.
		expect(await otto("say", "/budget 1")).toMatch(/^Daily budget set to 1 token\./);
		const before = (await debug("/debug")).modelCalls;
		expect(await otto("say", "/memory")).toMatch(
			/^Otto's Memory, root Topic t0: 1 of 12 entries, \d+ tokens in each request to the model\.\n- f1 \(fact\): "the owner's coffee"\n$/,
		);
		const fact = await otto("say", "/memory f1");
		expect(fact).toMatch(
			/^Fact f1: "the owner's coffee" \(in Topic t0; \d+ tokens to read\)\nTold (\S+), last updated \1\.\nThe owner takes it black, no sugar\.\n$/,
		);
		expect(await otto("say", "/memory f9")).toMatch(
			/^There is no Fact f9\. Usage: \/memory .* Memory is unchanged\.\n$/,
		);
		expect(await otto("say", "/memory coffee")).toMatch(/^"coffee" isn't a Topic or Fact id\. Usage: \/memory /);
		expect((await debug("/debug")).modelCalls).toBe(before);
	});

	it("shows the /memory lines and Otto's replies in the Conversation, as the TUI and the phone hold it", async () => {
		const client = createHost<OttoPrincipal>({ onError: (error) => console.error("chord client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		client.connect(
			webSocketLink(new WebSocket(`ws://127.0.0.1:${port}/chord`) as never),
			{ principal: { kind: "otto" } },
			BACKGROUND_CONTEXT,
		);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		try {
			const lines = () => conversation.entries.value.map((line) => `${line.who}: ${line.text}`);
			await conversation.say({ text: "/memory t0" }, BACKGROUND_CONTEXT);
			const deadline = Date.now() + 10_000;
			while (lines().at(-2) !== "owner: /memory t0") {
				if (Date.now() > deadline) throw new Error(`never saw the Chord /memory line in:\n${lines().join("\n")}`);
				await sleep(50);
			}
			const seen = lines();
			expect(seen.at(-1)).toMatch(/^otto: Otto's Memory, root Topic t0: 1 of 12 entries/);
			for (const said of ["/memory", "/memory f1", "/memory f9"]) {
				const i = seen.indexOf(`owner: ${said}`);
				expect(i).toBeGreaterThanOrEqual(0);
				expect(seen[i + 1]).toMatch(/^otto: (Otto's Memory|Fact f1|There is no Fact f9)/);
			}
			expect(conversation.answering.value).toBe(false);
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	});
});
