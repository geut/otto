// End to end for routine events: a real workerd under `wrangler dev` hosts Otto (scripted model), and the real
// `otto link` follows the fake factory's event stream with a short routine interval. A burst of routine events brings
// one Factory view for the Snapshot and no model run; the object hibernates between events with the stream followed; an answer from
// the Snapshot shows the status the update carried; and a judgment event still reaches Otto within seconds while
// routine updates are held back.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, type Host, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	type CannedAnswer,
	defaultAnswers,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
} from "../../factory-bridge/test/fake-factory.ts";
import { cli, config, freePort, idleAlarm, root, sleep, start, wranglerBin } from "./processes.ts";

const EVERY_MS = 8_000;
const ACTIVE = "geut-otto-5-12345678";
const FAILED = "geut-otto-6-87654321";
const OPEN = "/v1/tickets?status=open";

/** The factory's open tickets, with the one ticket's title set to `title`. */
function openTickets(title: string): CannedAnswer {
	const answer = defaultAnswers()[OPEN] as { body: { items: Array<Record<string, unknown>>; nextCursor: null } };
	return { body: { ...answer.body, items: answer.body.items.map((item) => ({ ...item, title })) } };
}

type Debug = { instance: string; alarm: number | null; bridges: number; modelCalls: number; received: string[] };

describe("routine events refresh Otto's Snapshot, at most once an interval", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let bridge: ReturnType<typeof start>;
	let client: Host<OttoPrincipal> | undefined;
	let conversation: Reference<typeof Conversation> | undefined;

	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }).catch(
			(error: { stdout: string }) => error,
		);
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	/** A bridge message's type; a frame that isn't JSON (a Chord frame) has none. */
	const typeOf = (frame: string): unknown => {
		try {
			return JSON.parse(frame).type;
		} catch {
			return undefined;
		}
	};
	/** The Snapshot updates among what Otto received, which `/debug` keeps across hibernation. */
	const updates = (received: string[]) => received.filter((frame) => typeOf(frame) === "view");
	const lines = () => conversation?.entries.value ?? [];
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(lines())}`);
			await sleep(50);
		}
	};
	/** Routine events: cards, and runs starting on an active ticket. Returns the last revision. */
	const routineBurst = (count: number) => {
		let last = 0;
		for (let i = 0; i < count; i += 1) last = factory.emit(i % 2 === 0 ? "card" : "run_started", i % 2 ? ACTIVE : null);
		return last;
	};
	const handled = (revision: number) =>
		until(
			async () => new RegExp(`last revision ${revision}\\b`).test((await otto("status")).stdout),
			`revision ${revision} handled`,
		);

	beforeAll(async () => {
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		factory = await startFakeFactory();
		setTicket(factory, ACTIVE, { status: "active" });
		env = {
			OTTO_HOME: home,
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
			OTTO_ROUTINE_EVERY_MS: String(EVERY_MS),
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
		bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("following the factory's events");
		await bridge.until("linked to Otto");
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

	it("sends one Snapshot update for a burst of routine events, then the events inside the interval in one more, with no model call", async () => {
		// The welcome's own view, with no event; then its interval passes, so the next one goes at once.
		await until(async () => updates((await debug()).received).length === 1, "the welcome's view");
		await sleep(EVERY_MS);
		factory.set(OPEN, openTickets("First status"));
		const startedAt = Date.now();
		await handled(routineBurst(10));
		await until(async () => updates((await debug()).received).length === 2, "the first update");
		// The burst's later events, and more, come inside the interval: held back.
		factory.set(OPEN, openTickets("Second status"));
		await handled(routineBurst(10));
		expect(Date.now() - startedAt).toBeLessThan(EVERY_MS - 2_000);
		expect(updates((await debug()).received)).toHaveLength(2);
		// Once the interval is up, one update brings them all.
		await until(async () => updates((await debug()).received).length === 3, "the second update", EVERY_MS + 5_000);
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(EVERY_MS - 500);
		const [, first, second] = updates((await debug()).received).map((frame) => JSON.parse(frame));
		expect(first.view.tickets[0].title).toBe("First status");
		expect(second.view.tickets[0].title).toBe("Second status");
		// No model ran, no work is due, and nothing else crossed for the routine events.
		const after = await debug();
		expect(after).toMatchObject({ modelCalls: 0, alarm: idleAlarm(), bridges: 1 });
		expect(after.received.join("\n")).not.toContain(FACTORY_TOKEN);
		// Besides what the bridge says of the factory (after its welcome, and when that changes), which no event causes.
		expect(after.received.map(typeOf).filter((type) => type !== "factory_reach")).toEqual([
			"hello",
			"project",
			"view",
			"view",
			"view",
		]);
		expect((await otto("status")).stdout).toMatch(/^snapshot last updated \d{4}-\d\d-\d\dT[\d:.]+Z$/m);
		// No events, no updates. Otto may hibernate meanwhile (idle for about 10 s, `otto status` above included).
		await sleep(EVERY_MS + 1_000);
		expect(updates((await debug()).received)).toHaveLength(3);
	});

	it("hibernates between events while `otto link` follows the event stream", async () => {
		const before = await debug();
		expect(before).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		expect(factory.streams).toBe(1);
		await sleep(20_000);
		const after = await debug();
		// A new instance on the same socket: the object hibernated, so no timer was left pending.
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		expect(factory.streams).toBe(1);
		// Hibernating lost none of the updates received before it, and no update came without an event.
		expect(updates(before.received)).toHaveLength(3);
		expect(updates(after.received)).toEqual(updates(before.received));
	});

	it("answers from the Snapshot with the status and time of the last update, and has no line of the routine events", async () => {
		client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		client.connect(
			webSocketLink(new WebSocket(`ws://127.0.0.1:${port}/chord`) as never),
			{ principal: { kind: "otto" } },
			BACKGROUND_CONTEXT,
		);
		conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		await sleep(500);
		expect(lines()).toEqual([]);
		// Otto can't read the factory's status now: it answers from the Snapshot.
		factory.set(OPEN, { destroy: true });
		const { stdout } = await otto("say", "what's running?");
		expect(stdout).toMatch(
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \(the factory's status as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\n/,
		);
		expect(stdout).toContain('"Second status"');
		factory.set(OPEN, openTickets("Third status"));
	});

	it("posts a judgment event within seconds while routine updates are held back", async () => {
		await sleep(EVERY_MS);
		const sent = updates((await debug()).received).length;
		// One update goes at once; the next routine events wait the interval.
		await handled(routineBurst(2));
		await until(async () => updates((await debug()).received).length > sent, "an update");
		const held = updates((await debug()).received).length;
		expect(held).toBe(sent + 1);
		await handled(routineBurst(4));
		setTicket(factory, FAILED, { status: "failed" });
		const emitted = Date.now();
		factory.emit("worktree_failed", FAILED);
		await until(() => lines().some((line) => line.text.startsWith("[Ticket geut/otto#8 failed")), "the post");
		expect(Date.now() - emitted).toBeLessThan(EVERY_MS - 2_000);
		// Still held back meanwhile.
		expect(updates((await debug()).received)).toHaveLength(held);
		await until(async () => updates((await debug()).received).length === held + 1, "the held update", EVERY_MS + 5_000);
	});
});
