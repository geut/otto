import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	evolve,
	type Host,
	lit,
	memoryLinkPair,
	method,
	obj,
	opt,
	type Reference,
	remote,
	str,
	union,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { localDaemon } from "@earendil-works/pi-env";
import { afterEach, describe, expect, it } from "vitest";
import {
	Conversation,
	conversationMethods,
	conversationState,
	NEEDS_YOU_HEADLINE,
	needsYouState,
	OttoHost,
	type OttoPrincipal,
	type RunningTool,
} from "../src/conversation.ts";
import type { FactoryReads } from "../src/factory.ts";
import type { LaptopPort } from "../src/laptop.ts";
import { Otto } from "../src/otto.ts";
import { type ReadFailure, type StatusData, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels, type ScriptedToolCall, SECOND_OPINION_MODEL } from "../src/testing.ts";

/** "unsure <topic>" makes the model ask the owner about <topic>, with two options. */
const ASK: ScriptedToolCall = {
	line: /^unsure/,
	tool: "ask_owner",
	args: (line) => {
		const topic = line.slice("unsure ".length);
		return {
			decision: `What to do about ${topic}?`,
			options: [`Merge ${topic}`, `Wait on ${topic}`],
			reasoning: `I lean to waiting on ${topic}: its tests are flaky.`,
		};
	},
};

/** What Otto's line for the scripted Needs you about `topic` reads. */
const askedLine = (id: string, topic: string) =>
	[
		`otto: [Needs you ${id}: "What to do about ${topic}?"]`,
		`1. "Merge ${topic}"`,
		`2. "Wait on ${topic}"`,
		`Otto's reasoning: "I lean to waiting on ${topic}: its tests are flaky."`,
		`Answer with /answer ${id} <option number or your own words>.`,
	].join("\n");

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** The Conversation's earlier versions as released, for clients built then. */
const ConversationV1 = remote("otto.conversation", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: conversationState,
	// Version 1 as released, `ask` included (#20).
	methods: {
		...conversationMethods,
		ask: method(
			obj({ text: str({ min: 1 }) }),
			union([
				obj({ kind: lit("answer"), text: str() }),
				obj({ kind: lit("unanswered"), reason: str(), detail: opt(str()) }),
			]),
		),
	},
});
const ConversationV2 = evolve(ConversationV1, (e) => e.addState("needsYou", needsYouState));

/** Otto serving its Conversation, and a Chord client linked to it that holds the Conversation. */
async function linked(options: Parameters<typeof echoModels>[0] = {}, factory?: FactoryReads, laptop?: LaptopPort) {
	const errors: unknown[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model: ECHO_MODEL,
		secondOpinion: SECOND_OPINION_MODEL,
		wakeHost: async () => {},
		...(factory === undefined ? {} : { factory }),
		...(laptop === undefined ? {} : { laptop }),
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: (error) => errors.push(error) });
	cleanup.push(() => server.close(context));
	const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: (error) => errors.push(error) });
	await client.load([], context);
	cleanup.push(() => client.close(context));
	const [near, far] = memoryLinkPair();
	server.accept(far, { principal: { kind: "owner" } }, context);
	client.connect(near, { principal: { kind: "otto" } }, context);
	const conversation = await client.get(Conversation, {}, context);
	cleanup.push(async () => conversation.release());
	return { otto, conversation, errors, client };
}

/** A laptop whose sessions are this machine's own pi-env daemon, in a temp directory. */
function localLaptop(): LaptopPort {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "otto-conversation-")));
	return {
		project: () => cwd,
		openSession: async (token, events) => {
			const child = spawn(localDaemon(), ["serve", "--token", token], { cwd, stdio: "pipe" });
			child.stdout.on("data", (chunk: Buffer) => events.data(chunk));
			child.once("close", (code) => events.end(`exited (${code})`));
			return { write: (data) => void child.stdin.write(data), close: () => child.stdin.end() };
		},
	};
}

async function until<T>(read: () => T, check: (value: T) => boolean, ms = 5_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = read();
		if (check(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const texts = (conversation: Reference<typeof Conversation>) =>
	conversation.entries.value.map((line) => `${line.who}: ${line.text}`);

describe("Otto's Conversation over Chord", () => {
	it("shows lines said through `say`, with Otto's answers", async () => {
		const { otto, conversation } = await linked();
		await otto.say({ sayId: toSayId("s1"), text: "hello" });
		expect(
			await until(
				() => texts(conversation),
				(lines) => lines.length === 2,
			),
		).toEqual(["owner: hello", 'otto: heard "hello" (line 1)']);
		expect(conversation.answering.value).toBe(false);
		expect(conversation.answer.value).toBe("");
	});

	it("shows a tool-calling turn only by its answer, with no empty line for the call", async () => {
		const { conversation } = await linked({ toolCalls: [{ line: /running/, tool: "factory_status" }] });
		await conversation.say({ text: "what's running?", waitForAnswer: true }, context);
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.length === 2,
		);
		expect(lines[0]).toBe("owner: what's running?");
		expect(lines[1]).toMatch(
			/^otto: \[Not live: the factory can't be reached, and there is no Snapshot of the factory's status yet, so Otto doesn't know it\.\]\nbridge_unreachable: /,
		);
	});

	it("shows /budget lines and Otto's replies, said over Chord or through `say`, without the model", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await linked({ calls });
		await conversation.say({ text: "/budget 50000", waitForAnswer: true }, context);
		await otto.say({ sayId: toSayId("b1"), text: "/budget" });
		await conversation.say({ text: "/budget nope" }, context);
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.length === 6,
		);
		expect(lines[0]).toBe("owner: /budget 50000");
		expect(lines[1]).toMatch(/^otto: Daily budget set to 50,000 tokens\. Today \(\d{4}-\d{2}-\d{2}, UTC\)/);
		expect(lines[2]).toBe("owner: /budget");
		expect(lines[3]).toMatch(
			/^otto: Today \(\d{4}-\d{2}-\d{2}, UTC\) Otto has spent 0 tokens of its daily budget of 50,000/,
		);
		expect(lines[4]).toBe("owner: /budget nope");
		expect(lines[5]).toMatch(/^otto: Usage: \/budget/);
		expect(calls.count).toBe(0);
		expect(conversation.answering.value).toBe(false);
	});

	it("shows /memory lines and Otto's replies, said over Chord or through `say`, without the model", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await linked({ calls });
		await conversation.say({ text: "/memory", waitForAnswer: true }, context);
		await otto.say({ sayId: toSayId("m1"), text: "/memory f4" });
		await conversation.say({ text: "/memory everything" }, context);
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.length === 6,
		);
		expect(lines[0]).toBe("owner: /memory");
		expect(lines[1]).toMatch(/^otto: Otto's Memory, root Topic t0: 0 of 12 entries, \d+ tokens in each request/);
		expect(lines[2]).toBe("owner: /memory f4");
		expect(lines[3]).toMatch(/^otto: There is no Fact f4\. Usage: \/memory /);
		expect(lines[4]).toBe("owner: /memory everything");
		expect(lines[5]).toMatch(/^otto: "everything" isn't a Topic or Fact id\. Usage: \/memory /);
		expect(calls.count).toBe(0);
		expect(conversation.answering.value).toBe(false);
	});

	it("routes /budget, /memory, /needs and /answer each to its own reply in one Otto, without the model", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await linked({ calls });
		await conversation.say({ text: "/budget", waitForAnswer: true }, context);
		await otto.say({ sayId: toSayId("r1"), text: "/memory" });
		await conversation.say({ text: "/needs", waitForAnswer: true }, context);
		await otto.say({ sayId: toSayId("r2"), text: "/answer n9 1" });
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.length === 8,
		);
		expect(lines[0]).toBe("owner: /budget");
		expect(lines[1]).toMatch(/^otto: Today \(\d{4}-\d{2}-\d{2}, UTC\) Otto has spent 0 tokens/);
		expect(lines[2]).toBe("owner: /memory");
		expect(lines[3]).toMatch(/^otto: Otto's Memory, root Topic t0: 0 of 12 entries/);
		expect(lines[4]).toBe("owner: /needs");
		expect(lines[5]).toBe("otto: No Needs you is open.");
		expect(lines[6]).toBe("owner: /answer n9 1");
		expect(lines[7]).toMatch(/^otto: No Needs you "n9"\. \/needs lists the open ones\./);
		expect(calls.count).toBe(0);
		expect(conversation.answering.value).toBe(false);
	});

	it("answers a line said over Chord, in the Conversation `say` continues", async () => {
		const { otto, conversation } = await linked();
		await otto.say({ sayId: toSayId("s1"), text: "one" });
		await conversation.say({ text: "two" }, context);
		await until(
			() => texts(conversation),
			(lines) => lines.includes('otto: heard "two" (line 2)'),
		);
		expect(await otto.say({ sayId: toSayId("s3"), text: "three" })).toEqual({
			kind: "answer",
			text: 'heard "three" (line 3)',
		});
	});

	it("shows the answer growing while Otto writes it", async () => {
		const { conversation } = await linked({ tokensPerSecond: 20 });
		const seen = new Set<string>();
		const watch = await conversation.answer.watch(context);
		watch.start(async (call) => {
			if (call.kind === "value" && call.value) seen.add(call.value);
		});
		cleanup.push(async () => void (await watch.stop()));
		await conversation.say({ text: "a longer line, so the answer takes a while" }, context);
		await until(
			() => conversation.answering.value,
			(answering) => answering,
		);
		const full = 'heard "a longer line, so the answer takes a while" (line 1)';
		await until(
			() => texts(conversation),
			(lines) => lines.includes(`otto: ${full}`),
		);
		// At least two successively longer proper prefixes arrived before the finished answer.
		const partials = [...seen].filter((text) => text !== full);
		expect(partials.length).toBeGreaterThanOrEqual(2);
		for (const [i, partial] of partials.entries()) {
			expect(full.startsWith(partial)).toBe(true);
			if (i > 0) expect(partial.length).toBeGreaterThan(partials[i - 1]?.length ?? 0);
		}
		expect(conversation.answering.value).toBe(false);
		expect(conversation.answer.value).toBe("");
	});

	it("labels a Snapshot answer with its age in the Conversation, as `say` does, and never a live one", async () => {
		const status: StatusData = { tickets: [], more: false, agents: [] };
		let failure: ReadFailure | undefined;
		const { otto, conversation } = await linked(
			// A model that words every result as live, dropping that it came from the Snapshot.
			{ toolCalls: [{ line: /running/, tool: "factory_status" }], answerWith: () => "Nothing is running right now." },
			{ read: async () => (failure === undefined ? { ok: true, data: status } : { ok: false, failure }) },
		);
		await conversation.say({ text: "what's running?", waitForAnswer: true }, context);
		failure = { kind: "bridge_unreachable", detail: "no bridge is linked" };
		await conversation.say({ text: "what's running now?", waitForAnswer: true }, context);
		const said = await otto.say({ sayId: toSayId("s1"), text: "what's running, said?" });
		failure = undefined;
		await conversation.say({ text: "what's running again?", waitForAnswer: true }, context);
		const label =
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \(the factory's status as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\nNothing is running right now\.$/;
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.length === 8,
		);
		expect(lines[0]).toBe("owner: what's running?");
		expect(lines[1]).toBe("otto: Nothing is running right now.");
		expect(lines[2]).toBe("owner: what's running now?");
		expect(lines[3]?.slice("otto: ".length)).toMatch(label);
		expect(lines[5]?.slice("otto: ".length)).toMatch(label);
		// `otto say` and the TUI show the same reply, label and all.
		expect(said).toEqual({ kind: "answer", text: lines[5]?.slice("otto: ".length) });
		expect(lines[7]).toBe("otto: Nothing is running right now.");
		expect(conversation.answer.value).toBe("");
	});

	it("labels a Snapshot answer, streaming and done, when the run is longer than the Conversation's window", async () => {
		const status: StatusData = { tickets: [], more: false, agents: [] };
		const reads = { count: 0 };
		const READS = 120;
		const { conversation } = await linked(
			{
				// One turn of many reads: past the window's 100 entries, it keeps the newest 50, without the owner's line.
				toolCalls: [
					{ line: /^once/, tool: "factory_status" },
					{
						line: /running/,
						tool: "factory_status",
						also: Array.from({ length: READS - 1 }, () => ({ tool: "factory_status" })),
					},
				],
				answerWith: () => "ok",
				tokensPerSecond: 150,
				paceResults: true,
			},
			{
				read: async () => {
					reads.count += 1;
					// The first read is live; every later one finds the factory down, and answers from the Snapshot.
					return reads.count === 1
						? { ok: true, data: status }
						: { ok: false, failure: { kind: "factory_unreachable" } };
				},
			},
		);
		await conversation.say({ text: "once, what's running?", waitForAnswer: true }, context);
		const seen: string[] = [];
		const watch = await conversation.answer.watch(context);
		watch.start(async (call) => {
			if (call.kind === "value" && call.value) seen.push(call.value);
		});
		cleanup.push(async () => void (await watch.stop()));
		await conversation.say({ text: "what's running now?", waitForAnswer: true }, context);
		const lines = await until(
			() => conversation.entries.value,
			(seenLines) =>
				seenLines.at(-1)?.text.endsWith(`\n${Array.from({ length: READS }, () => "ok").join("\n")}`) === true,
			20_000,
		);
		// The window starts mid-run: the owner's line asking is out of it.
		expect(lines.some((line) => line.text === "what's running now?")).toBe(false);
		const label =
			/^\[Not live: the factory can't be reached, so this answer is from Otto's Snapshot \(the factory's status as of \d\d:\d\d UTC \(less than a minute ago\)\)\.\]\n/;
		const answer = lines.at(-1)?.text ?? "";
		expect(answer).toMatch(label);
		expect(reads.count).toBe(1 + READS);
		// Every partial answer shown while it streamed carried the label too.
		const partials = seen.filter((text) => text !== answer);
		expect(partials.length).toBeGreaterThan(0);
		for (const partial of partials) expect(partial).toMatch(label);
	}, 60_000);

	it("shows a Needs you as Otto's line, lists it in `needsYou` while open, and keeps the line once answered", async () => {
		const { otto, conversation } = await linked({ toolCalls: [ASK] });
		expect(conversation.needsYou.value).toEqual([]);
		await conversation.say({ text: "unsure PR 7", waitForAnswer: true }, context);
		await conversation.say({ text: "unsure PR 8", waitForAnswer: true }, context);
		const open = await until(
			() => conversation.needsYou.value,
			(items) => items.length === 2,
		);
		const [seven, eight] = open.map((item) => item.id);
		expect(open[0]).toEqual({
			id: seven,
			decision: "What to do about PR 7?",
			options: ["Merge PR 7", "Wait on PR 7"],
			reasoning: "I lean to waiting on PR 7: its tests are flaky.",
		});
		const asked = await until(
			() => texts(conversation),
			(lines) => lines.includes(askedLine(eight ?? "", "PR 8")),
		);
		expect(asked).toContain(askedLine(seven ?? "", "PR 7"));
		expect(
			NEEDS_YOU_HEADLINE.exec(
				askedLine(seven ?? "", "PR 7")
					.slice("otto: ".length)
					.split("\n")[0] ?? "",
			)?.[1],
		).toBe(seven);

		// Answered over Chord like any line: Otto carries on, the item leaves the open list, its line stays.
		await conversation.say({ text: `/answer ${seven} 2`, waitForAnswer: true }, context);
		await until(
			() => texts(conversation),
			(lines) => lines.includes(`otto: Carrying on with Needs you ${seven}: option 2, "Wait on PR 7"`),
		);
		await until(
			() => conversation.needsYou.value.map((item) => item.id),
			(ids) => ids.length === 1 && ids[0] === eight,
		);
		expect(texts(conversation)).toContain(askedLine(seven ?? "", "PR 7"));
		expect(await otto.needsYou()).toHaveLength(1);
	});

	it("still serves a client built before `needsYou` (version 1)", async () => {
		const { otto, client } = await linked({ toolCalls: [ASK] });
		const old = await client.get(ConversationV1, {}, context);
		cleanup.push(async () => old.release());
		await otto.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		const lines = await until(
			() => old.entries.value.map((line) => line.text),
			(seen) => seen.some((text) => text.startsWith("[Needs you ")),
		);
		expect(lines.find((text) => text.startsWith("[Needs you "))).toMatch(
			/^\[Needs you [0-9a-f]{8}: "What to do about PR 7\?"\]\n1\. /,
		);
		expect("needsYou" in old).toBe(false);
	});
});

describe("the tools Otto is running", () => {
	const SLOW: ScriptedToolCall = {
		line: /^slow$/,
		tool: "bash",
		args: { command: "printf '\\033[2J<b>one</b>\\n'; sleep 0.6; echo two; sleep 0.6; echo three; sleep 0.6" },
	};

	it("are served with their output growing while the call runs, and leave when it ends", async () => {
		const { conversation } = await linked({ toolCalls: [SLOW] }, undefined, localLaptop());
		expect(conversation.runningTools.value).toEqual([]);
		const seen: RunningTool[][] = [];
		const watch = await conversation.runningTools.watch(context);
		watch.start(async (call) => {
			if (call.kind === "value") seen.push(structuredClone(call.value) as RunningTool[]);
		});
		await conversation.say({ text: "slow", waitForAnswer: true }, context);
		await until(
			() => conversation.runningTools.value,
			(tools) => tools.length === 0,
		);
		await watch.stop();
		const outputs = seen.flat().map(({ name, output }) => {
			expect(name).toBe("bash");
			return output;
		});
		// The escape comes visible, never as a control character.
		const full = "^[[2J<b>one</b>\ntwo\nthree\n";
		for (const output of outputs) expect(full.startsWith(output)).toBe(true);
		expect(outputs).toEqual(expect.arrayContaining(["^[[2J<b>one</b>\n", "^[[2J<b>one</b>\ntwo\n", full]));
		await until(
			() => texts(conversation).at(-1) ?? "",
			(line) => /^otto: .*three/s.test(line),
		);
	});

	it("aren't seen by a client built before them (version 2), which works as before", async () => {
		const { client } = await linked({ toolCalls: [SLOW, ASK] }, undefined, localLaptop());
		const old = await client.get(ConversationV2, {}, context);
		cleanup.push(async () => old.release());
		await old.say({ text: "slow", waitForAnswer: true }, context);
		await old.say({ text: "unsure PR 7", waitForAnswer: true }, context);
		await until(
			() => old.needsYou.value,
			(items) => items.length === 1,
		);
		await until(
			() => old.entries.value,
			(lines) => lines.some((line) => line.who === "otto" && line.text.includes("three")),
		);
		expect("runningTools" in old).toBe(false);
	});
});

describe("ask over Chord", () => {
	it("resolves to the settled answer of this submission, not the words before its tool call", async () => {
		const { conversation } = await linked({
			toolCalls: [{ line: /^what's running/, tool: "factory_status", preamble: "Let me check the factory." }],
		});
		const outcome = await conversation.ask({ text: "what's running?" }, context);
		expect(outcome).toEqual({
			kind: "answer",
			text: expect.stringMatching(/^\[Not live: .*\]\nbridge_unreachable: /),
		});
		expect((outcome as { text: string }).text).not.toContain("Let me check the factory.");
		// The preamble is its own line in the Conversation, before the answer.
		const lines = await until(
			() => texts(conversation),
			(seen) => seen.some((line) => line.startsWith("otto: [Not live")),
		);
		expect(lines).toContain("otto: Let me check the factory.");
	});

	it("answers each ask on its own, the same words twice included", async () => {
		const { conversation } = await linked();
		expect(await conversation.ask({ text: "hello" }, context)).toEqual({
			kind: "answer",
			text: 'heard "hello" (line 1)',
		});
		expect(await conversation.ask({ text: "hello" }, context)).toEqual({
			kind: "answer",
			text: 'heard "hello" (line 2)',
		});
	});
});
