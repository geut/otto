// End to end for judgment events: a real workerd under `wrangler dev` hosts Otto (scripted model), the real `otto link`
// follows the fake factory's event stream, and a Chord client holds the Conversation. A judgment event the factory emits
// shows as Otto's post within seconds; one recorded while Otto can't be reached, or sent again after a bridge restart,
// is posted once; and nothing Otto receives holds the factory token.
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
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
} from "../../factory-bridge/test/fake-factory.ts";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const QUESTION = "geut-otto-8-3e8e6d10";
const FAILED = "geut-otto-5-12345678";
const LIMIT = "geut-otto-6-87654321";

/** Otto's post on a ticket (all of the fake factory's tickets are geut/otto#8), from its headline to its link. */
const post = (headline: string, kind: string) =>
	`${headline}\nSuggestion: look into geut/otto#8 (${kind}) and answer it.\nNext step: ${NEXT[kind]}\n[Open the issue](https://github.com/geut/otto/issues/9)`;
const NEXT: Record<string, string> = {
	question: "answer the agent's question in the factory.",
	limit: "decide in the factory whether it may go past the limit.",
	failure: "look at why it stopped, then retry it in the factory.",
};

describe("Otto posts each judgment event in the Conversation", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let host: ReturnType<typeof start>;
	let bridge: ReturnType<typeof start>;
	let state: string;
	let client: Host<OttoPrincipal>;
	let conversation: Reference<typeof Conversation>;
	/** Between `otto link` and workerd: it can hold back Otto's acknowledgments. */
	let proxy: LinkProxy;

	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }).catch(
			(error: { stdout: string }) => error,
		);
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { bridges: number; received: string[] };
	const lines = () => conversation.entries.value;
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(lines())}`);
			await sleep(50);
		}
	};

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
	const stopHost = async () => {
		const exited = new Promise((resolve) => host.child.once("exit", resolve));
		host.kill();
		await exited;
	};
	const startBridge = async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("following the factory's events");
	};
	/** Hold Otto's Conversation over a Chord link straight to the object, as `otto tui` does. */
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

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		factory = await startFakeFactory();
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = {
			OTTO_HOME: home,
			OTTO_URL: proxy.url,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
		};
		await startHost();
		await startBridge();
		await bridge.until("linked to Otto");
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
		await releaseConversation().catch(() => {});
		for (const child of children) child.kill();
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("shows a judgment event as Otto's post within seconds, with no owner line, and the bridge holds it no more", async () => {
		setTicket(factory, QUESTION, {
			status: "waiting_for_user",
			attention: [{ ...attentionItem("q1", "agent_question"), question: `Which key, ${FACTORY_TOKEN}?` }],
		});
		const emitted = Date.now();
		factory.emit("runtime_terminal", QUESTION);
		await until(() => lines().length > 0, "the post");
		const elapsed = Date.now() - emitted;
		expect(elapsed).toBeLessThan(10_000);
		expect(lines().map(({ who, text }) => ({ who, text }))).toEqual([
			{
				who: "otto",
				text: post('[Ticket geut/otto#8 an agent asks a question: "Which key, [redacted]?".]', "question"),
			},
		]);
		await until(async () => /0 judgment events wait/.test((await otto("status")).stdout), "the acknowledgment");
		// The judgment event crossed once, scrubbed: nothing Otto received holds the token.
		const { received } = await debug();
		expect(received.filter((frame) => frame.includes('"judgment"'))).toHaveLength(1);
		expect(received.join("\n")).not.toContain(FACTORY_TOKEN);
		expect(JSON.stringify(lines())).not.toContain(FACTORY_TOKEN);
	});

	it("posts a judgment event recorded while Otto can't be reached once it is back, once though the bridge restarted", async () => {
		await stopHost();
		await bridge.until("Otto can't be reached");
		setTicket(factory, FAILED, { status: "failed" });
		factory.emit("worktree_failed", FAILED);
		await until(async () => /1 judgment event waits/.test((await otto("status")).stdout), "the event recorded");
		// The bridge restarts too while Otto is down: the event waits on disk.
		const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
		bridge.kill();
		await exited;
		await startHost();
		await startBridge();
		await bridge.until("linked to Otto");
		await releaseConversation();
		await holdConversation();
		// The status reason is the fake factory's own.
		const failure = post('[Ticket geut/otto#8 failed (status failed): "The agent asked a question.".]', "failure");
		await until(() => lines().some((line) => line.text === failure), "the post after the restart");
		await until(async () => /0 judgment events wait/.test((await otto("status")).stdout), "the acknowledgment");
		await sleep(1_000);
		expect(lines().filter((line) => line.text === failure)).toHaveLength(1);
		expect(lines().every((line) => line.who === "otto")).toBe(true);
	});

	it("posts a judgment event once when its acknowledgment is lost and the bridge restarts and sends it again", async () => {
		// Otto admits the event and acknowledges it, but the acknowledgment never reaches the bridge.
		proxy.holdJudged = true;
		setTicket(factory, LIMIT, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		const revision = factory.emit("stop", LIMIT);
		const judged = JSON.stringify({ type: "judged", revision });
		const limit = post('[Ticket geut/otto#8 reached a limit: "policy_limit l1?".]', "limit");
		await until(() => lines().some((line) => line.text === limit), "the limit post");
		await until(
			() => proxy.dropped.includes(judged),
			`Otto's acknowledgment ${judged} in ${JSON.stringify(proxy.fromOtto)}`,
		);
		// The bridge still holds it.
		expect((await otto("status")).stdout).toMatch(/1 judgment event waits/);

		// The bridge restarts, and sends what it holds again; this time the acknowledgment gets through.
		const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
		bridge.kill();
		await exited;
		proxy.holdJudged = false;
		await startBridge();
		await bridge.until("sending 1 judgment event(s) to Otto");
		await until(async () => /0 judgment events wait/.test((await otto("status")).stdout), "the acknowledgment");
		// Otto acknowledged the same revision twice: once held back, once after the bridge sent it again.
		expect(proxy.fromOtto.filter((text) => text === judged)).toHaveLength(2);
		await sleep(3_000);
		expect(lines().filter((line) => line.text === limit)).toHaveLength(1);
		expect(lines().every((line) => line.who === "otto")).toBe(true);
	});
});
