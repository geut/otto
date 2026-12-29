// End to end for the daily budget's gate: a real workerd under `wrangler dev` hosts Otto (scripted model), the real
// `otto link` follows the fake factory's event stream, and a Chord client holds the Conversation. Under the budget a
// judgment event is looked into; past it (`/budget 1`) one is shown by its headline, held, acknowledged, and nothing
// runs for it, while `otto say` is still answered and counted. Otto says once a day that it reached the budget, also
// after workerd restarts.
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

const HELD = "Held for today's budget: Otto didn't look into it. Ask about it if you want it looked into.";
const ISSUE = "[Open the issue](https://github.com/geut/otto/issues/9)";
const NOTICE =
	/^Otto reached today's budget: [\d,]+ tokens spent of 1 token \(\d{4}-\d{2}-\d{2}, UTC\)\. Unprompted work, such as looking into judgment events, is paused until 00:00 UTC\. Your messages are still answered\.$/;

/** Today's spend in a `/budget` reply. */
const spentIn = (reply: string) => {
	const match = /has spent ([\d,]+) tokens? of/.exec(reply);
	if (match?.[1] === undefined) throw new Error(`no spend in ${JSON.stringify(reply)}`);
	return Number(match[1].replaceAll(",", ""));
};

describe("Past the daily budget, Otto does nothing unprompted, still answers the owner, and says so once", () => {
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
	let proxy: LinkProxy;

	const otto = async (...args: string[]) =>
		(await promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }))
			.stdout;
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			received: string[];
			lastModelRequest: { sections: Record<string, string>; message: string | null };
		};
	const lines = () => conversation.entries.value.map(({ who, text }) => `${who}: ${text}`);
	const notices = () => lines().filter((line) => NOTICE.test(line.replace(/^otto: /, "")));
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}:\n${lines().join("\n")}`);
			await sleep(50);
		}
	};
	const acknowledged = () => until(async () => /0 judgment events wait/.test(await otto("status")), "the ack");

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
		env = { OTTO_HOME: home, OTTO_URL: proxy.url, OTTO_FACTORY_URL: factory.url, OTTO_FACTORY_TOKEN: FACTORY_TOKEN };
		await startHost();
		bridge = start({ name: "otto link", args: [cli, "link"], env });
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
		await releaseConversation().catch(() => {});
		for (const child of children) child.kill();
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("looks into a judgment event under the budget, going as far as its initiative says", async () => {
		expect(await otto("say", "/character initiative 10")).toBe("Dial set. Initiative: 10 (band 0–19)\n");
		setTicket(factory, QUESTION, {
			status: "waiting_for_user",
			attention: [{ ...attentionItem("q1", "agent_question"), question: "USD or tokens?" }],
		});
		factory.emit("runtime_terminal", QUESTION);
		const post =
			'otto: [Ticket geut/otto#8 an agent asks a question: "USD or tokens?".]\n' +
			"Suggestion: look into geut/otto#8 (question) and answer it.\n" +
			// At this initiative, no next step.
			ISSUE;
		await until(() => lines().includes(post), "Otto's post");
		const { message, sections } = (await debug()).lastModelRequest;
		expect(message).toMatch(/^A judgment event from the factory on ticket geut\/otto#8: question\./);
		expect(sections.character).toContain("When you are given a judgment event from the factory: Only report it:");
		expect(sections.character).not.toContain("suggest what the owner could do next");
		await acknowledged();
		expect(notices()).toHaveLength(0);
	});

	it("past the budget, shows a judgment event by its headline, held, acknowledges it, and runs nothing for it", async () => {
		expect(await otto("say", "/budget 1")).toMatch(/^Daily budget set to 1 token\./);
		const spent = spentIn(await otto("say", "/budget"));
		// The first post spent more than one token: the next check finds the budget reached.
		expect(spent).toBeGreaterThan(1);
		// The lowered budget is already reached: the notice shows at once, before any judgment event or owner line.
		await until(() => notices().length === 1, "the notice after /budget 1");
		const seen = lines();
		expect(seen.findIndex((line) => NOTICE.test(line.replace(/^otto: /, "")))).toBe(
			seen.indexOf("owner: /budget 1") + 2,
		);

		setTicket(factory, FAILED, { status: "failed" });
		const revision = factory.emit("worktree_failed", FAILED);
		const held = `otto: [Ticket geut/otto#8 failed (status failed): "The agent asked a question.".]\n${HELD}\n${ISSUE}`;
		await until(() => lines().includes(held), "the held event");
		await acknowledged();
		// Acknowledged once, and not sent again.
		const judged = JSON.stringify({ type: "judged", revision });
		expect(proxy.fromOtto.filter((text) => text === judged)).toHaveLength(1);
		await sleep(2_000);
		expect(lines().filter((line) => line === held)).toHaveLength(1);
		expect((await debug()).received.filter((frame) => frame.includes(`"revision":${revision}`))).toHaveLength(1);
		// No model run: the spend didn't move, and no post answers it.
		expect(spentIn(await otto("say", "/budget"))).toBe(spent);
		expect(lines().some((line) => line.includes("(failure) and answer it"))).toBe(false);
		expect(conversation.answering.value).toBe(false);
		// The notice came once, when the budget was first seen reached.
		expect(notices()).toHaveLength(1);
	});

	it("past the budget, still answers `otto say`, and /budget shows the spend grown by it", async () => {
		const before = spentIn(await otto("say", "/budget"));
		expect(await otto("say", "/character initiative 90")).toBe("Dial set. Initiative: 90 (band 80–100)\n");
		expect(spentIn(await otto("say", "/budget"))).toBe(before);
		expect(await otto("say", "hello")).toMatch(/^heard "hello" \(line \d+\)\n$/);
		expect(spentIn(await otto("say", "/budget"))).toBeGreaterThan(before);
		expect(notices()).toHaveLength(1);
	});

	it("adds no second notice for more judgment events, owner lines, or a restart the same day", async () => {
		host.kill();
		await host.child.exitCode;
		await startHost();
		await bridge.until("linked to Otto");
		await releaseConversation();
		await holdConversation();

		expect(await otto("say", "after the restart")).toMatch(/^heard "after the restart" \(line \d+\)\n$/);
		setTicket(factory, LIMIT, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		factory.emit("stop", LIMIT);
		const held = `otto: [Ticket geut/otto#8 reached a limit: "policy_limit l1?".]\n${HELD}\nNext step: decide in the factory whether it may go past the limit.\n${ISSUE}`;
		await until(() => lines().includes(held), "the second held event");
		await acknowledged();
		await sleep(1_000);
		expect(notices()).toHaveLength(1);
		const seen = lines();
		// The notice says what it should, and comes before the first held event.
		expect(seen.findIndex((line) => NOTICE.test(line.replace(/^otto: /, "")))).toBeLessThan(
			seen.findIndex((line) => line.includes(HELD)),
		);
	});
});
