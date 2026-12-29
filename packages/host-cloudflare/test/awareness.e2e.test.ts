// End to end for the Factory view with no event to prompt it: a real workerd under `wrangler dev` hosts Otto, and the
// real `otto link` (through a proxy that can cut its link) reads the fake factory. Otto's Snapshot follows the factory
// after a dropped link, a bridge restart, a dropped event stream and, on a quiet factory, the backstop; a read that
// isn't whole is never sent and leaves the Snapshot as it was.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FactoryView } from "@otto/core/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	attentionItem,
	defaultAnswers,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
} from "../../factory-bridge/test/fake-factory.ts";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const OPEN = "/v1/tickets?status=open";
const AGENTS = "/v1/agents";
const ASKING = "geut-otto-8-3e8e6d10";
const RECONCILE_MS = 3_000;

describe("Otto's Snapshot follows the factory with no event", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let proxy: LinkProxy;
	let bridge: ReturnType<typeof start>;
	/** What `/factory` answered before any bridge had linked. */
	let beforeAnyView: string;

	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }).catch(
			(error: { stdout: string }) => error,
		);
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { modelCalls: number; received: string[] };
	/** The views Otto received, in order. */
	const views = async (): Promise<FactoryView[]> =>
		(await debug()).received
			.filter((frame) => frame.startsWith('{"type":"view"'))
			.map((frame) => JSON.parse(frame).view);
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(50);
		}
	};
	const viewTitled = (title: string, timeoutMs?: number) =>
		until(async () => (await views()).at(-1)?.tickets[0]?.title === title, `a view with "${title}"`, timeoutMs);
	/** The factory's one open ticket gets this title (and these fields), and no event says so. */
	const openTicket = (title: string, fields: object = {}) => {
		const [item] = (defaultAnswers()[OPEN] as { body: { items: Array<{ updatedAt: string }> } }).body.items;
		if (item === undefined) throw new Error("no canned ticket");
		factory.listOpen([{ ...item, title, ...fields }]);
	};
	/** What Otto answers while the factory's status can't be read: its Snapshot. */
	const snapshotAnswer = async () => {
		factory.set(AGENTS, { destroy: true });
		const { stdout } = await otto("say", "what's running?");
		factory.set(AGENTS, defaultAnswers()[AGENTS] ?? {});
		expect(stdout).toMatch(/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot/);
		return stdout;
	};
	const startBridge = async (more: Record<string, string> = {}) => {
		bridge = start({ name: "otto link", args: [cli, "link"], env: { ...env, ...more } });
		children.push(bridge);
		await bridge.until("linked to Otto");
		await bridge.until("following the factory's events");
	};
	const stopBridge = async () => {
		const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
		bridge.kill();
		await exited;
	};

	beforeAll(async () => {
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		factory = await startFakeFactory();
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = {
			OTTO_HOME: home,
			OTTO_URL: proxy.url,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
			OTTO_ROUTINE_EVERY_MS: "1000",
			// Out of the way: only the backstop's own tests shorten it.
			OTTO_RECONCILE_EVERY_MS: "600000",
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
		beforeAnyView = (await otto("say", "/factory")).stdout;
		openTicket("At startup");
		await startBridge();
	});

	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);

	afterAll(async () => {
		for (const child of children) child.kill();
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("gets a view on startup, and another once a dropped link is back", async () => {
		await viewTitled("At startup");
		expect(await views()).toHaveLength(1);
		proxy.cut();
		openTicket("While the link was down");
		await viewTitled("While the link was down");
		expect(await snapshotAnswer()).toContain('"While the link was down"');
	});

	it("never gets a view read before the link dropped, once the link is back", async () => {
		const agentReads = () => factory.requests.filter(({ path }) => path === AGENTS).length;
		const welcomes = () => proxy.fromOtto.filter((frame) => frame.includes('"type":"welcome"')).length;
		openTicket("Before the drop");
		// A read that has its tickets, and waits for its agents.
		const release = factory.hold(AGENTS);
		const asked = agentReads();
		const seen = (await views()).length;
		proxy.cut();
		await until(() => agentReads() > asked, "a read held halfway");
		await sleep(500);
		const welcomed = welcomes();
		proxy.cut();
		openTicket("After the drop");
		await until(() => welcomes() > welcomed, "the next welcome");
		release();
		await until(async () => (await views()).length > seen, "a view");
		expect((await views()).slice(seen).map(({ tickets }) => tickets[0]?.title)).toEqual(["After the drop"]);
	});

	it("gets a view once a restarted bridge is welcomed", async () => {
		await stopBridge();
		openTicket("While the bridge was down");
		await startBridge();
		await viewTitled("While the bridge was down");
		expect(await snapshotAnswer()).toContain('"While the bridge was down"');
	});

	it("gets a view once the event stream is back, though no event follows", async () => {
		factory.dropStreams();
		openTicket("While the stream was down");
		await viewTitled("While the stream was down");
		expect(factory.events).toEqual([]);
	});

	it("gets a change on a quiet factory within one backstop interval", async () => {
		await stopBridge();
		await startBridge({ OTTO_RECONCILE_EVERY_MS: String(RECONCILE_MS) });
		const before = (await views()).length;
		await until(async () => (await views()).length > before, "a backstop view");
		openTicket("Changed quietly");
		await viewTitled("Changed quietly", RECONCILE_MS + 2_000);
		expect(await snapshotAnswer()).toContain('"Changed quietly"');
		expect(factory.events).toEqual([]);
		// Nothing so far but the test's own questions ran the model: a view runs none.
		const { modelCalls } = await debug();
		const seen = (await views()).length;
		await until(async () => (await views()).length > seen, "another backstop view");
		expect((await debug()).modelCalls).toBe(modelCalls);
	});

	it("never gets a read that isn't whole: the Snapshot stays, and otto status says why", async () => {
		// A detail that disagrees with its summary, on every try.
		openTicket("Torn", {
			key: ASKING,
			status: "waiting_for_user",
			needsUser: true,
			updatedAt: "2026-12-18T10:00:00.000Z",
		});
		setTicket(factory, ASKING, { status: "active", updatedAt: "2026-12-18T10:00:01.000Z" });
		const why = (reason: string) =>
			until(async () => (await otto("status")).stdout.includes(`: ${reason}`), `"${reason}" in otto status`);
		await why("the factory changed while it was read");
		const kept = await views();
		expect(kept.at(-1)?.tickets[0]?.title).toBe("Changed quietly");
		// The factory gone halfway: the tickets answer, the agents don't.
		openTicket("Half read");
		factory.set(AGENTS, { destroy: true });
		await why("the factory can't be reached");
		await sleep(RECONCILE_MS);
		expect(await views()).toEqual(kept);
		const { stdout } = await otto("say", "what's running?");
		expect(stdout).toContain('"Changed quietly"');
		expect(stdout).not.toMatch(/Half read|Torn/);
		// Whole again, the next backstop brings it.
		factory.set(AGENTS, defaultAnswers()[AGENTS] ?? {});
		await viewTitled("Half read");
	});

	it("never gets the agents from before a change with the tickets from after it", async () => {
		const asked = (route: string) => factory.requests.filter(({ path }) => path === route).length;
		const page = `${OPEN}&limit=200`;
		// Right after a view, so the read held is a whole new one.
		openTicket("Closing");
		await viewTitled("Closing");
		const [pages, agents] = [asked(page), asked(AGENTS)];
		const release = factory.hold(page);
		await until(() => asked(page) > pages && asked(AGENTS) > agents, "a read with its tickets held");
		await sleep(200);
		const kept = await views();
		expect(kept.at(-1)?.agents).toHaveLength(1);
		// The run finishes and its ticket closes, and no event says so.
		factory.set(AGENTS, { body: { items: [] } });
		factory.listOpen([]);
		release();
		// Once that read asked for the agents again, no later try gets anything.
		await until(() => asked(AGENTS) > agents + 1, "the agents read again");
		factory.set(AGENTS, { destroy: true });
		await until(async () => (await otto("status")).stdout.includes("; not updated at "), "why, in otto status");
		// Otto's last view and its time stand.
		expect(await views()).toEqual(kept);
		const { stdout } = await otto("say", "what's running?");
		expect(stdout).toContain('"Closing"');
		factory.set(AGENTS, { body: { items: [] } });
		await until(async () => (await views()).length > kept.length, "a whole view");
		expect((await views()).at(-1)).toMatchObject({ tickets: [], agents: [] });
		factory.set(AGENTS, defaultAnswers()[AGENTS] ?? {});
	});

	it("gets what waits on the owner with its judgment event's fingerprint, only https: links, and never the token", async () => {
		const updatedAt = "2026-12-18T11:00:00.000Z";
		setTicket(factory, ASKING, {
			status: "waiting_for_user",
			attention: [{ ...attentionItem("q1", "agent_question"), question: `Which key, ${FACTORY_TOKEN}?` }],
			updatedAt,
		});
		openTicket("Asking", {
			key: ASKING,
			status: "waiting_for_user",
			needsUser: true,
			updatedAt,
			sourceRef: "https://github.com/geut/otto/issues/8",
			pullRequest: { url: "http://github.com/geut/otto/pull/9" },
		});
		await viewTitled("Asking");
		factory.emit("runtime_terminal", ASKING);
		const judgment = async () => (await debug()).received.find((frame) => frame.startsWith('{"type":"judgment"'));
		await until(async () => (await judgment()) !== undefined, "the judgment event");
		const event = JSON.parse((await judgment()) ?? "");
		const ticket = (await views()).at(-1)?.tickets[0];
		expect(event.identity).toMatch(/^[0-9a-f]{64}$/);
		expect(ticket?.waiting).toMatchObject({ kind: "question", identity: event.identity });
		expect(ticket?.issue).toBe("https://github.com/geut/otto/issues/8");
		expect(ticket).not.toHaveProperty("pullRequest");
		expect((await debug()).received.join("\n")).not.toContain(FACTORY_TOKEN);
		for (const { method } of factory.requests) expect(method).toBe("GET");
	});

	it("answers /factory without the model: none yet, live, stale with the bridge gone, then live and current", async () => {
		expect(beforeAnyView).toMatch(/^Otto has no view of the factory yet: no factory bridge is linked/);
		const { modelCalls } = await debug();
		// The question the last test left open, once a view newer than its judgment event has it.
		const seen = (await views()).length;
		await until(async () => (await views()).length > seen, "a view after the judgment event");
		const live = (await otto("say", "/factory")).stdout;
		expect(live).toMatch(/^The factory as of \d\d:\d\d UTC \(/);
		expect(live).toMatch(/Waiting on your decision \(1\):\n- \S+ "Asking"/);
		expect(live).toContain("](https://github.com/geut/otto/issues/8)");

		// The factory still answers, but not with a whole view, and the bridge stays linked.
		factory.set(AGENTS, { status: 503, body: {} });
		const failed = /^\[Not live: the bridge's last try to read the factory failed .* as of /;
		await until(async () => failed.test((await otto("say", "/factory")).stdout), "the failed read's label");
		expect((await otto("say", "/factory")).stdout).toContain('"Asking"');
		factory.set(AGENTS, defaultAnswers()[AGENTS] ?? {});
		await until(
			async () => (await otto("say", "/factory")).stdout.startsWith("The factory as of "),
			"a live view again",
		);

		await stopBridge();
		const label = /^\[Not live: no factory bridge is linked\. This is Otto's last view of the factory, as of /;
		await until(async () => label.test((await otto("say", "/factory")).stdout), "the stale label");
		const stale = (await otto("say", "/factory")).stdout;
		expect(stale).toMatch(label);
		expect(stale.split("\n").slice(1)).toEqual(live.split("\n").slice(1));

		// The question is answered while the bridge is away, and no event says so.
		const updatedAt = "2026-12-18T12:00:00.000Z";
		setTicket(factory, ASKING, { status: "active", attention: [], updatedAt });
		openTicket("Resolved meanwhile", { key: ASKING, status: "active", needsUser: false, updatedAt });
		await startBridge({ OTTO_RECONCILE_EVERY_MS: "600000" });
		await viewTitled("Resolved meanwhile");
		await until(async () => !(await otto("say", "/factory")).stdout.startsWith("[Not live"), "a live answer");
		const current = (await otto("say", "/factory")).stdout;
		expect(current).toMatch(/^The factory as of /);
		expect(current).toMatch(/Waiting on your decision: none\.\n\nRunning \(1\):\n- \S+ "Resolved meanwhile"/);
		expect(current).not.toContain("Asking");
		expect((await debug()).modelCalls).toBe(modelCalls);
	});
});
