// End to end for the gate on Otto's writes: a real workerd under `wrangler dev` hosts Otto (scripted model, scripted
// Second opinion), and the real `otto link`, started in a temp project beside a fake factory, makes the writes there.
// The owner says each line with `otto say`, answers the Needs you a disagreement raises, and reads the log with `/audit`.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createHost, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { FACTORY_TOKEN, type FakeFactory, startFakeFactory } from "../../factory-bridge/test/fake-factory.ts";
import { cli, config, freePort, start, wranglerBin } from "./processes.ts";

/** The ticket the fake factory lists a running agent for. */
const LIVE_TICKET = "geut-otto-7-ab6b5d15";

describe("Otto's writes, through the Second opinion and the hard limits", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let project: string;
	let env: Record<string, string>;
	let factory: FakeFactory;
	/** The Needs you of the write the Second opinion disagreed with, which the audit log names. */
	let disputed: string;

	const temp = (prefix: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	};
	const say = async (line: string) =>
		(await promisify(execFile)(process.execPath, [cli, "say", line], { env: { ...process.env, ...env } })).stdout;
	const secondOpinions = async () => {
		const debug = (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { secondOpinions: number };
		return debug.secondOpinions;
	};
	const inProject = (path: string) => join(project, path);
	const read = (path: string) => readFileSync(inProject(path), "utf8");
	/** What `use` makes of the Conversation, as a Chord client on a link of its own. */
	const overChord = async <T>(use: (conversation: Reference<typeof Conversation>) => T | Promise<T>): Promise<T> => {
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		try {
			return await use(conversation);
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	};

	const conversationLines = () => overChord(({ entries }) => entries.value.map((line) => line.text));

	beforeAll(async () => {
		port = await freePort();
		project = temp("otto-project-");
		factory = await startFakeFactory();
		env = {
			OTTO_HOME: temp("otto-"),
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
		};
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", temp("otto-e2e-state-"));
		const host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		const bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: project });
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

	afterAll(async () => {
		for (const child of children) child.kill();
		await factory?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("makes a write the Second opinion agrees with", async () => {
		const before = await secondOpinions();
		await say("write agreed.txt: by Otto");
		expect(read("agreed.txt")).toBe("by Otto");
		expect(await secondOpinions()).toBe(before + 1);
	});

	it("sends a write the Second opinion disagrees with to the owner, whose go-ahead leads Otto to make it", async () => {
		const sent = await say("write disputed.txt: [disagree]");
		disputed = /Needs you ([0-9a-f]{8})\b/.exec(sent)?.[1] ?? "";
		expect(disputed, sent).not.toBe("");
		expect(existsSync(inProject("disputed.txt"))).toBe(false);
		const raised = (await conversationLines()).find((line) => line.startsWith(`[Needs you ${disputed}: `));
		expect(raised).toContain("Let Otto run write");
		// Both views: Otto's reason, and the Second opinion's.
		expect(raised).toContain("Otto's reason: The owner asked for it.");
		expect(raised).toContain("That goes too far.");

		const before = await secondOpinions();
		expect(await say(`/answer ${disputed} 1`)).toContain(`Answered Needs you ${disputed} with option 1, "go ahead"`);
		await vi.waitFor(() => expect(read("disputed.txt")).toBe("[disagree]"), 15_000);
		expect(await secondOpinions()).toBe(before);
	});

	it("refuses a write to the factory's state database, without a Second opinion", async () => {
		mkdirSync(inProject(".factory/db"), { recursive: true });
		writeFileSync(inProject(".factory/db/state.sqlite"), "state");
		const before = await secondOpinions();
		const refused = await say("write .factory/db/state.sqlite: gone");
		expect(refused).toContain("write was refused by a hard limit");
		expect(refused).toContain("is in the factory's state database, which Otto never touches");
		expect(read(".factory/db/state.sqlite")).toBe("state");
		expect(await secondOpinions()).toBe(before);
	});

	it("refuses a write in a live run's worktree, without a Second opinion, and makes one among the ticket files", async () => {
		const file = `.factory/worktrees/${LIVE_TICKET}/notes.md`;
		mkdirSync(dirname(inProject(file)), { recursive: true });
		const before = await secondOpinions();
		const refused = await say(`write ${file}: by Otto`);
		expect(refused).toContain("write was refused by a hard limit");
		expect(refused).toContain(`is in the worktree of a live run (ticket "${LIVE_TICKET}")`);
		expect(existsSync(inProject(file))).toBe(false);
		expect(await secondOpinions()).toBe(before);

		const plan = `.factory/tickets/${LIVE_TICKET}/plan.md`;
		await say(`write ${plan}: by Otto`);
		expect(read(plan)).toBe("by Otto");
		expect(await secondOpinions()).toBe(before + 1);

		// The run ended: its worktree is like any other directory.
		factory.set("/v1/agents", { body: { items: [] } });
		await say(`write ${file}: by Otto`);
		expect(read(file)).toBe("by Otto");
		expect(await secondOpinions()).toBe(before + 2);
	});

	it("lists those calls with `/audit`, and shows the disagreement and the owner's answer with `/audit <id>`", async () => {
		// Newest first: the calls of the tests above.
		const records = (await say("/audit")).split("\n").filter((line) => /^a\d+: /.test(line));
		const told = records.map((line) => line.replace(/^a\d+: .*? UTC, /, ""));
		const ranAs = /^a\d+/.exec(records[4] ?? "")?.[0];
		const asked = /^a\d+/.exec(records[5] ?? "")?.[0];
		const agreed = "write: Second opinion agreed; ran";
		const refused = "write: refused by a hard limit; not run";
		expect(told).toEqual([
			agreed,
			agreed,
			refused,
			refused,
			`write: owner said go ahead (Needs you ${disputed}); ran`,
			`write: Second opinion disagreed; sent to the owner as Needs you ${disputed}, answered option 1, "go ahead", then made again as ${ranAs}`,
			agreed,
		]);

		const shown = await say(`/audit ${asked}`);
		expect(shown).toContain("Verdict: Second opinion disagreed");
		expect(shown).toContain('Its reasoning: "That goes too far."');
		expect(shown).toContain('Owner\'s answer: option 1, "go ahead"');
		expect(shown).toContain(`Later call on the go-ahead: ${ranAs}, `);
	});

	it("shows a Chord client the exact call, takes its answer, and gives the first outcome again on a new link", async () => {
		// Just past where the decision's text cuts the arguments.
		const content = `${"long ".repeat(200)}[disagree]`;
		const sent = await say(`write tapped.txt: ${content}`);
		const needsYou = /Needs you ([0-9a-f]{8})\b/.exec(sent)?.[1] ?? "";
		const request = { needsYou, answer: "1", requestId: "tap-1" };
		const answered = { result: "answered", option: 1, text: "go ahead" };
		const before = await secondOpinions();
		await overChord(async (conversation) => {
			const shown = conversation.needsYou.value.find((item) => item.id === needsYou);
			expect(shown?.decision).not.toContain("[disagree]");
			expect(conversation.gatedCalls.value).toEqual([
				{ needsYou, tool: "write", args: JSON.stringify({ path: "tapped.txt", content }) },
			]);
			const invalid = { ...request, answer: "3", requestId: "tap-0" };
			expect(await conversation.answerNeedsYou(invalid, BACKGROUND_CONTEXT)).toEqual({ result: "invalid" });
			expect(existsSync(inProject("tapped.txt"))).toBe(false);
			expect(await conversation.answerNeedsYou(request, BACKGROUND_CONTEXT)).toEqual(answered);
		});
		// Otto makes the call again, streamed at the scripted model's 10 tokens a second.
		await vi.waitFor(() => expect(read("tapped.txt")).toBe(content), 90_000);
		expect(await secondOpinions()).toBe(before);
		rmSync(inProject("tapped.txt"));
		await overChord(async (conversation) => {
			expect(await conversation.answerNeedsYou(request, BACKGROUND_CONTEXT)).toEqual(answered);
			const late = { ...request, requestId: "tap-2" };
			expect(await conversation.answerNeedsYou(late, BACKGROUND_CONTEXT)).toEqual({ result: "already_answered" });
			expect(conversation.gatedCalls.value).toEqual([]);
		});
		const lines = await conversationLines();
		expect(lines.filter((line) => line === `/answer ${needsYou} 1`)).toHaveLength(2);
		expect(lines.filter((line) => line.startsWith(`Answered Needs you ${needsYou} with option 1`))).toHaveLength(1);
		expect(existsSync(inProject("tapped.txt"))).toBe(false);
	});

	it("takes a plain reply as the answer to the one open Needs you, and asks which one with two open", async () => {
		const idIn = (sent: string) => /Needs you ([0-9a-f]{8})\b/.exec(sent)?.[1] ?? "";
		/** The IDs `/needs` lists. */
		const open = async () => [...(await say("/needs")).matchAll(/^([0-9a-f]{8}): /gm)].map(([, id]) => id);
		const one = idIn(await say("write one.txt: [disagree]"));
		expect(await open()).toEqual([one]);
		const opinions = await secondOpinions();

		// Chat answers nothing, and the call made again raises nothing new.
		expect(await say("sounds risky")).toMatch(/^heard "sounds risky"/);
		expect(idIn(await say("write one.txt: [disagree]"))).toBe(one);
		expect(await open()).toEqual([one]);
		expect(await secondOpinions()).toBe(opinions);

		const two = idIn(await say("write two.txt: [disagree]"));
		expect(two).not.toBe(one);
		const which = await say("go ahead");
		expect(which).toContain("Which one do you mean? Nothing was answered.");
		expect(which).toContain(`${one}: "Let Otto run write with `);
		expect(which).toContain(`${two}: "Let Otto run write with `);
		expect(await open()).toEqual([one, two]);
		expect(existsSync(inProject("one.txt")) || existsSync(inProject("two.txt"))).toBe(false);

		expect(await say(`don't ${two}`)).toContain(`Answered Needs you ${two} with option 2, "don't"`);
		// On one link: a new one's first lines lack the model's, until their origins are read.
		await overChord(({ entries }) =>
			vi.waitFor(() => expect(entries.value.at(-1)?.text).toContain(`Carrying on with Needs you ${two}`), 15_000),
		);
		expect(await say("Yes, go ahead!")).toContain(`Answered Needs you ${one} with option 1, "go ahead"`);
		await vi.waitFor(() => expect(read("one.txt")).toBe("[disagree]"), 15_000);
		expect(existsSync(inProject("two.txt"))).toBe(false);
		expect(await secondOpinions()).toBe(opinions + 1);
		expect(await say("/needs")).toBe("No Needs you is open.\n");
	});

	it("closes a dismissed write for good: it never runs, isn't asked again, and the factory hears nothing", async () => {
		const line = "write dropped.txt: [disagree]";
		const id = /Needs you ([0-9a-f]{8})\b/.exec(await say(line))?.[1] ?? "";
		const opinions = await secondOpinions();
		const reads = factory.reads.length;
		expect(await say(`/dismiss ${id}`)).toBe(`Dismissed Needs you ${id}. Nothing was answered or run.\n`);
		expect(factory.reads).toHaveLength(reads);
		// With nothing open, a plain yes is chat.
		expect(await say("go ahead")).toMatch(/^heard "go ahead"/);
		expect(await say(line)).toContain(`Needs you ${id}, about this same call, was dismissed by the owner`);
		expect(await secondOpinions()).toBe(opinions);
		expect(await say("/needs")).toBe("No Needs you is open.\n");
		expect(existsSync(inProject("dropped.txt"))).toBe(false);
		expect(factory.requests.filter(({ method }) => method !== "GET")).toEqual([]);
		const log = await say("/audit");
		expect(log).toContain(`write: already dismissed by the owner (Needs you ${id}); not run`);
		expect(log).toContain(`sent to the owner as Needs you ${id}, dismissed by the owner, so it never ran`);
	});

	it("takes a Chord client's dismissal, and gives its first results again on a new link", async () => {
		const id = /Needs you ([0-9a-f]{8})\b/.exec(await say("write swiped.txt: [disagree]"))?.[1] ?? "";
		const request = { needsYou: [id, "nope"], requestId: "swipe-1" };
		const results = [
			{ needsYou: id, result: "dismissed" },
			{ needsYou: "nope", result: "not_found" },
		];
		await overChord(async (conversation) => {
			const status = () => conversation.needsYouStatus({ needsYou: [id] }, BACKGROUND_CONTEXT);
			expect(await status()).toEqual([{ needsYou: id, status: "open" }]);
			expect(await conversation.dismissNeedsYou(request, BACKGROUND_CONTEXT)).toEqual(results);
			expect(await status()).toEqual([{ needsYou: id, status: "dismissed" }]);
		});
		await overChord(async (conversation) => {
			expect(await conversation.dismissNeedsYou(request, BACKGROUND_CONTEXT)).toEqual(results);
			const late = { needsYou: id, answer: "1", requestId: "tap-late" };
			expect(await conversation.answerNeedsYou(late, BACKGROUND_CONTEXT)).toEqual({ result: "dismissed" });
			expect(conversation.needsYou.value).toEqual([]);
			expect(conversation.gatedCalls.value).toEqual([]);
		});
		const lines = await conversationLines();
		expect(lines.filter((line) => line === `/dismiss ${id} nope`)).toHaveLength(1);
		expect(existsSync(inProject("swiped.txt"))).toBe(false);
	});
});
