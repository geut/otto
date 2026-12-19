// End to end for the daily budget's reset: a real workerd under `wrangler dev` hosts Otto (scripted model), the real
// `otto link` follows the fake factory's event stream, and a Chord client holds the Conversation. Past the budget, the
// idle object's alarm waits at the next 00:00 UTC; the test moves the budget's clock (`/debug/clock`) to just short of
// midnight, the alarm fires there and starts the new day, and the object hibernates again. Then `/budget` shows the new
// day from 0 with the owner's budget unchanged, a judgment event is looked into again, and the new day gets its notice.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, type Host, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { nextUtcMidnight, utcDay } from "@otto/core";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
} from "../../factory-bridge/test/fake-factory.ts";
import { cli, config, freePort, idleAlarm, root, sleep, start, wranglerBin } from "./processes.ts";

const QUESTION = "geut-otto-8-3e8e6d10";
const FAILED = "geut-otto-5-12345678";

const HELD = "Held for today's budget: Otto didn't look into it. Ask about it if you want it looked into.";
const notice = (day: string) =>
	new RegExp(
		`^otto: Otto reached today's budget: [\\d,]+ tokens spent of 1 token \\(${day}, UTC\\)\\. Unprompted work, such as looking into judgment events, is paused until 00:00 UTC\\.`,
	);

type Debug = {
	instance: string;
	alarm: number | null;
	bridges: number;
	chords: number;
	modelCalls: number;
	clock: number;
	budgetDay: string | null;
};

describe("The object's alarm starts the daily budget's new day at 00:00 UTC", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let client: Host<OttoPrincipal>;
	let conversation: Reference<typeof Conversation>;
	/** The budget's UTC day before and after the clock moves. */
	let today: string;
	let tomorrow: string;

	const otto = async (...args: string[]) =>
		(await promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }))
			.stdout;
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	const lines = () => conversation.entries.value.map(({ who, text }) => `${who}: ${text}`);
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}:\n${lines().join("\n")}`);
			await sleep(100);
		}
	};
	/** A Chord client holding the Conversation, as `otto tui` does. While it is open, the object stays awake. */
	const holdConversation = async () => {
		client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
	};
	const releaseConversation = async () => {
		conversation.release();
		await client.close(BACKGROUND_CONTEXT);
	};
	const acknowledged = () => until(async () => /0 judgment events wait/.test(await otto("status")), "the ack");

	beforeAll(async () => {
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		factory = await startFakeFactory();
		env = {
			OTTO_HOME: home,
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
		};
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
				String(await freePort()),
				"--persist-to",
				state,
				"--show-interactive-dev-session=false",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		const bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
		await bridge.until("following the factory's events");
		await holdConversation();
	});

	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);

	afterAll(async () => {
		conversation?.release();
		await client?.close(BACKGROUND_CONTEXT).catch(() => {});
		for (const child of children) child.kill();
		await factory?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("past the budget and idle, keeps its alarm at the next 00:00 UTC", async () => {
		today = utcDay(Date.now());
		expect(await otto("say", "/budget 1")).toMatch(/^Daily budget set to 1 token\./);
		expect(await otto("say", "hello")).toMatch(/^heard "hello"/);
		await until(() => lines().some((line) => notice(today).test(line)), "today's notice");
		setTicket(factory, FAILED, { status: "failed" });
		factory.emit("worktree_failed", FAILED);
		await until(() => lines().some((line) => line.endsWith(HELD)), "the held event");
		await acknowledged();
		// Once the Harness has nothing to do, the alarm is the budget's next day, not a heartbeat.
		await until(async () => (await debug()).alarm === idleAlarm(), "the idle alarm at 00:00 UTC");
		// Nothing holds the object awake from here: the Conversation is let go, as when the TUI ends.
		await releaseConversation();
		await until(async () => (await debug()).chords === 0, "the Chord link to close");
	});

	it("fires at 00:00 UTC, starts the new day without running the Harness, and hibernates again", async () => {
		// The midnight that ends the ledger's day, today.
		const midnight = nextUtcMidnight(Date.now());
		tomorrow = utcDay(midnight);
		// Model calls on the instance the alarm will run on (woken here, if it had hibernated).
		const { modelCalls } = await debug();
		// The budget's clock reads 3 s short of it: the alarm comes forward to then. This wakes the object, and the alarm
		// fires on this same, warm instance: nothing reopens Otto, which would start the new day itself.
		const set = (await (await fetch(`http://127.0.0.1:${port}/debug/clock?at=${midnight - 3_000}`)).json()) as {
			instance: string;
			alarm: number;
			budgetDay: string | null;
		};
		expect(set.budgetDay).toBe(today);
		expect(set.alarm - Date.now()).toBeLessThanOrEqual(3_000);
		await sleep(set.alarm - Date.now() + 1_000);

		// The alarm itself moved the stored ledger to the new day, on the warm instance, read as is: no /budget, no reopen.
		// Then it armed the following midnight on the budget's clock, about a day on: no heartbeat, no Harness run.
		const before = await debug();
		expect(before.instance).toBe(set.instance);
		expect(before.budgetDay).toBe(tomorrow);
		expect(before.clock).toBeGreaterThanOrEqual(midnight);
		const ahead = (before.alarm ?? 0) - Date.now();
		expect(ahead).toBeGreaterThan(86_400_000 - 10_000);
		expect(ahead).toBeLessThanOrEqual(86_400_000);
		expect(before.modelCalls).toBe(modelCalls);

		// Nothing keeps it awake: a new instance after 20 s, with the same alarm.
		await sleep(20_000);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: before.alarm, modelCalls: 0 });
	});

	it("shows the new day from 0 with the owner's budget unchanged", async () => {
		expect(await otto("say", "/budget")).toBe(
			`Today (${tomorrow}, UTC) Otto has spent 0 tokens of its daily budget of 1 token.\n`,
		);
	});

	it("looks into a judgment event again, and posts the new day's notice when that reaches the budget", async () => {
		await holdConversation();
		setTicket(factory, QUESTION, {
			status: "waiting_for_user",
			attention: [{ ...attentionItem("q1", "agent_question"), question: "USD or tokens?" }],
		});
		factory.emit("runtime_terminal", QUESTION);
		const post = "Suggestion: look into geut/otto#8 (question) and answer it.";
		await until(() => lines().some((line) => line.endsWith(post)), "Otto's post");
		await acknowledged();
		await until(() => lines().some((line) => notice(tomorrow).test(line)), "the new day's notice");
		expect(lines().filter((line) => notice(today).test(line))).toHaveLength(1);
		expect(lines().filter((line) => notice(tomorrow).test(line))).toHaveLength(1);
	});
});
