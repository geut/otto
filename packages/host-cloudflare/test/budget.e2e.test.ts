// End to end for the daily budget: a real workerd under `wrangler dev` hosts Otto (scripted model), the real `otto link`
// dials it, and `otto say "/budget"` shows today's spend against the budget. The owner's `/budget <n>` outlives workerd
// restarting, and the exchange shows in the Conversation over Chord as the TUI sees it.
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

const today = () => new Date().toISOString().slice(0, 10);

/** Today's spend in a `/budget` reply. */
const spentIn = (reply: string) => {
	const match = /has spent ([\d,]+) tokens? of/.exec(reply);
	if (match?.[1] === undefined) throw new Error(`no spend in ${JSON.stringify(reply)}`);
	return Number(match[1].replaceAll(",", ""));
};

describe("Otto's daily budget, through `otto say`", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let env: Record<string, string>;
	let host: ReturnType<typeof start>;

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

	it("shows today's spend, the default budget of 2,000,000 tokens, and the UTC day", async () => {
		// The test Worker sets no OTTO_DAILY_BUDGET_TOKENS.
		expect(await otto("say", "/budget")).toBe(
			`Today (${today()}, UTC) Otto has spent 0 tokens of its daily budget of 2,000,000 tokens.\n`,
		);
	});

	it("counts the tokens Otto's answers spend, and /budget itself spends none", async () => {
		const before = spentIn(await otto("say", "/budget"));
		expect(await otto("say", "hello")).toBe('heard "hello" (line 1)\n');
		const after = spentIn(await otto("say", "/budget"));
		expect(after).toBeGreaterThan(before);
		expect(spentIn(await otto("say", "/budget"))).toBe(after);
	});

	it("sets the budget with /budget <n>, and keeps it after workerd restarts", async () => {
		expect(await otto("say", "/budget 50000")).toMatch(/^Daily budget set to 50,000 tokens\. Today \(/);
		expect(await otto("say", "/budget")).toMatch(/of its daily budget of 50,000 tokens\.\n$/);

		host.kill();
		await host.child.exitCode;
		await startHost();
		expect(await otto("say", "/budget")).toMatch(/of its daily budget of 50,000 tokens\.\n$/);
	});

	it("answers /budget with a malformed argument with its usage, and leaves the budget as it was", async () => {
		expect(await otto("say", "/budget lots")).toMatch(
			/^Usage: \/budget .* The budget is unchanged: 50,000 tokens\.\n$/,
		);
		expect(await otto("say", "/budget")).toMatch(/of its daily budget of 50,000 tokens\.\n$/);
	});

	it("shows the /budget lines and Otto's replies in the Conversation, as the TUI holds it", async () => {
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
			const shows = () => lines().filter((line) => line === "owner: /budget").length;
			// The lines `otto say` said, before this one: seven `/budget` shows.
			let deadline = Date.now() + 10_000;
			while (shows() < 7) {
				if (Date.now() > deadline) throw new Error(`never saw the said /budget lines in:\n${lines().join("\n")}`);
				await sleep(50);
			}
			await conversation.say({ text: "/budget" }, BACKGROUND_CONTEXT);
			deadline = Date.now() + 10_000;
			while (shows() < 8 || !lines().at(-1)?.startsWith("otto: ")) {
				if (Date.now() > deadline) throw new Error(`never saw the Chord /budget line in:\n${lines().join("\n")}`);
				await sleep(50);
			}
			const seen = lines();
			expect(seen).toContain("owner: /budget 50000");
			expect(seen).toContain("owner: /budget lots");
			// Each /budget line is followed by Otto's reply.
			for (const [i, line] of seen.entries()) {
				if (line.startsWith("owner: /budget")) expect(seen[i + 1]).toMatch(/^otto: (Today|Daily budget|Usage)/);
			}
			expect(seen.at(-1)).toMatch(/^otto: Today \(.*\) Otto has spent \d[\d,]* tokens of its daily budget of 50,000/);
			expect(conversation.answering.value).toBe(false);
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	});
});
