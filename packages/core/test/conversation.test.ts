import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	arr,
	bool,
	bytes,
	createHost,
	evolve,
	type Host,
	int,
	lit,
	memoryLinkPair,
	method,
	obj,
	oneOf,
	opt,
	type Reference,
	remote,
	str,
	union,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, type JsonObject, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { localDaemon } from "@earendil-works/pi-env";
import { afterEach, describe, expect, it } from "vitest";
import {
	Conversation,
	NEEDS_YOU_HEADLINE,
	OttoHost,
	type OttoPrincipal,
	type RunningTool,
} from "../src/conversation.ts";
import type { FactoryReads } from "../src/factory.ts";
import type { LaptopPort } from "../src/laptop.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { type JudgmentEvent, type ReadFailure, type StatusData, toSayId } from "../src/protocol.ts";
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

/**
 * The Conversation's earlier versions as released, for clients built then. Their schemas are written out here, never
 * imported from the source: a change there to what a released version sends or takes must fail to bind these.
 */
const ConversationV1 = remote("otto.conversation", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: {
		entries: arr(obj({ id: str(), who: oneOf("owner", "otto"), text: str() })),
		answering: bool(),
		answer: str(),
	},
	// Version 1 as released, `ask` included (#20).
	methods: {
		say: method(obj({ text: str({ min: 1 }), waitForAnswer: opt(bool()) })),
		ask: method(
			obj({ text: str({ min: 1 }) }),
			union([
				obj({ kind: lit("answer"), text: str() }),
				obj({ kind: lit("unanswered"), reason: str(), detail: opt(str()) }),
			]),
		),
	},
});
const ConversationV2 = evolve(ConversationV1, (e) =>
	e.addState("needsYou", arr(obj({ id: str(), decision: str(), options: arr(str()), reasoning: str() }))),
);
const ConversationV3 = evolve(ConversationV2, (e) =>
	e.addState("runningTools", arr(obj({ name: str(), output: str() }))),
);
const ConversationV4 = evolve(ConversationV3, (e) =>
	e
		.addState("gatedCalls", arr(obj({ needsYou: str(), tool: str(), args: str() })))
		.addState("needsYouAsked", arr(obj({ needsYou: str(), at: int({ min: 0 }) })))
		.addMethod(
			"answerNeedsYou",
			obj({ needsYou: str({ min: 1 }), answer: str(), requestId: str({ min: 1 }) }),
			union([
				obj({ result: lit("answered"), option: opt(int()), text: str() }),
				obj({ result: lit("already_answered") }),
				obj({ result: lit("not_found") }),
				obj({ result: lit("invalid") }),
			]),
		),
);
const ConversationV5 = evolve(ConversationV4, (e) =>
	e
		.state("entries", arr(obj({ id: str(), who: oneOf("owner", "otto"), text: str(), image: opt(bool()) })))
		.addState(
			"images",
			arr(
				obj({
					line: str(),
					requestId: str({ min: 1 }),
					type: oneOf("image/png", "image/jpeg"),
					width: int({ min: 1 }),
					height: int({ min: 1 }),
					bytes: int({ min: 1 }),
					shrunk: bool(),
				}),
			),
		)
		.addMethod(
			"sayImage",
			obj({ image: bytes(), type: str(), note: opt(str()), requestId: str({ min: 1 }) }),
			union([
				obj({ result: lit("said") }),
				obj({ result: lit("unsupported_type"), message: str() }),
				obj({ result: lit("too_large"), message: str() }),
				obj({ result: lit("unreadable"), message: str() }),
				obj({ result: lit("model_cannot_see"), model: str(), message: str() }),
			]),
		)
		.addMethod(
			"readImage",
			obj({ line: str() }),
			union([
				obj({ result: lit("image"), type: oneOf("image/png", "image/jpeg"), image: bytes() }),
				obj({ result: lit("not_found") }),
			]),
		),
);
const ConversationV6 = evolve(ConversationV5, (e) =>
	e
		.result(
			"answerNeedsYou",
			union([
				obj({ result: lit("answered"), option: opt(int()), text: str() }),
				obj({ result: lit("already_answered") }),
				obj({ result: lit("not_found") }),
				obj({ result: lit("invalid") }),
				obj({ result: lit("dismissed") }),
			]),
		)
		.addMethod(
			"dismissNeedsYou",
			obj({ needsYou: arr(str({ min: 1 }), { min: 1 }), requestId: str({ min: 1 }) }),
			arr(
				obj({
					needsYou: str(),
					result: oneOf("dismissed", "already_dismissed", "already_answered", "not_found"),
					answer: opt(obj({ option: opt(int()), text: str() })),
				}),
			),
		)
		.addMethod(
			"needsYouStatus",
			obj({ needsYou: arr(str({ min: 1 })) }),
			arr(
				obj({
					needsYou: str(),
					status: oneOf("open", "answered", "dismissed", "not_found"),
					answer: opt(obj({ option: opt(int()), text: str() })),
				}),
			),
		),
);

/** Otto serving its Conversation, and a Chord client linked to it that holds the Conversation. */
async function linked(
	options: Parameters<typeof echoModels>[0] = {},
	factory?: FactoryReads,
	laptop?: LaptopPort,
	more: Partial<OttoOptions> = {},
) {
	const errors: unknown[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model: ECHO_MODEL,
		secondOpinion: SECOND_OPINION_MODEL,
		wakeHost: async () => {},
		images: await createNodePiImages({ worker: false }),
		...(factory === undefined ? {} : { factory }),
		...(laptop === undefined ? {} : { laptop }),
		...more,
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: (error) => errors.push(error) });
	cleanup.push(() => server.close(context));
	/** Another client, on a link of its own. */
	const connect = async () => {
		const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: (error) => errors.push(error) });
		await client.load([], context);
		cleanup.push(() => client.close(context));
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind: "owner" } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		const conversation = await client.get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		return { client, conversation };
	};
	return { otto, errors, connect, ...(await connect()) };
}

const tempProject = () => realpathSync(mkdtempSync(join(tmpdir(), "otto-conversation-")));

/** A laptop whose sessions are this machine's own pi-env daemon, in a temp directory. */
function localLaptop(cwd = tempProject()): LaptopPort {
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

describe("a Needs you answered or dismissed over Chord", () => {
	/** `write <path>: <content>` makes the model call `write`; the Second opinion disagrees when it holds "[disagree]". */
	const WRITE: ScriptedToolCall = {
		line: /^write /,
		tool: "write",
		args: (line) => {
			const [, path = "", content = ""] = /^write (\S+): (.*)$/s.exec(line) ?? [];
			return { path, content };
		},
	};
	const setup = async () => {
		const cwd = tempProject();
		const calls = { count: 0 };
		const held = await linked({ toolCalls: [WRITE, ASK], calls }, undefined, localLaptop(cwd));
		const { conversation, otto } = held;
		const say = (text: string) => conversation.say({ text, waitForAnswer: true }, context);
		/** Says `line`, which raises a Needs you, and resolves to its ID. */
		const raise = async (line: string) => {
			const known = conversation.needsYou.value.map((item) => item.id);
			await otto.say({ sayId: toSayId(crypto.randomUUID()), text: line });
			const isNew = (item: { id: string }) => !known.includes(item.id);
			return (await until(() => conversation.needsYou.value.find(isNew), Boolean))?.id ?? "";
		};
		const carriesOn = (id: string) =>
			until(
				() => texts(conversation).filter((line) => line.startsWith(`otto: Carrying on with Needs you ${id}`)),
				(lines) => lines.length > 0,
			);
		const file = (path: string) => (existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8") : undefined);
		return { ...held, calls, say, raise, carriesOn, file };
	};
	const answer = (
		conversation: Reference<typeof Conversation>,
		needsYou: string,
		words: string,
		requestId: string = crypto.randomUUID(),
	) => conversation.answerNeedsYou({ needsYou, answer: words, requestId }, context);

	it("shows each open gated call with its whole arguments, and none for an ordinary Needs you", async () => {
		const { conversation, otto, raise, carriesOn } = await setup();
		expect(conversation.gatedCalls.value).toEqual([]);
		const content = `${"long ".repeat(400)}[disagree]`;
		const gated = await raise(`write a.txt: ${content}`);
		await raise("unsure PR 7");
		expect(conversation.needsYou.value).toHaveLength(2);
		expect(conversation.needsYou.value[0]?.decision).not.toContain("[disagree]");
		expect(conversation.gatedCalls.value).toEqual([
			{ needsYou: gated, tool: "write", args: JSON.stringify({ path: "a.txt", content }) },
		]);
		// When each was asked, oldest first.
		const items = await otto.needsYou();
		expect(items).toHaveLength(2);
		expect(conversation.needsYouAsked.value).toEqual(items.map(({ id, askedAt }) => ({ needsYou: id, at: askedAt })));
		await answer(conversation, gated, "2");
		await carriesOn(gated);
		expect(conversation.gatedCalls.value).toEqual([]);
	});

	it("lets exactly the gated call through, once, with option 1", async () => {
		const { conversation, raise, carriesOn, say, file } = await setup();
		const id = await raise("write a.txt: [disagree]");
		expect(await answer(conversation, id, "1")).toEqual({ result: "answered", option: 1, text: "go ahead" });
		await carriesOn(id);
		// Another call isn't covered; the same one is, once.
		const other = await raise("write b.txt: [disagree]");
		expect(other).not.toBe(id);
		expect(file("b.txt")).toBeUndefined();
		await say("write a.txt: [disagree]");
		expect(file("a.txt")).toBe("[disagree]");
		// Used: made again, it neither runs nor goes to the owner.
		await say("write a.txt: [disagree]");
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1)?.includes("That let it through once, and it was used.") === true,
		);
		expect(conversation.needsYou.value.map((item) => item.id)).toEqual([other]);
	});

	it.each([
		["2", { result: "answered", option: 2, text: "don't" }],
		["go ahead, but later", { result: "answered", text: "go ahead, but later" }],
	])("doesn't let the call through with the answer %j", async (words, outcome) => {
		const { conversation, raise, carriesOn, say, file } = await setup();
		const id = await raise("write a.txt: [disagree]");
		expect(await answer(conversation, id, words)).toEqual(outcome);
		await carriesOn(id);
		// The answer stands: the same call isn't asked about again.
		await say("write a.txt: [disagree]");
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1)?.includes(`the owner already answered Needs you ${id} about this same call`) === true,
		);
		expect(conversation.needsYou.value).toEqual([]);
		expect(file("a.txt")).toBeUndefined();
	});

	it("answers one of two, in the Conversation as a typed /answer, and leaves the other open", async () => {
		const { conversation, raise, carriesOn, say } = await setup();
		const seven = await raise("unsure PR 7");
		const eight = await raise("unsure PR 8");
		expect(await answer(conversation, seven, " 2 ")).toEqual({ result: "answered", option: 2, text: "Wait on PR 7" });
		await carriesOn(seven);
		expect(conversation.needsYou.value.map((item) => item.id)).toEqual([eight]);
		await say(`/answer ${eight} 2`);
		await carriesOn(eight);
		/** The owner's line and Otto's reply for the answer to `id`, its ID and PR left out. */
		const told = (id: string, pr: string) => {
			const lines = texts(conversation);
			const at = lines.indexOf(`owner: /answer ${id} 2`);
			return lines.slice(at, at + 2).map((line) => line.replaceAll(id, "<id>").replaceAll(pr, "<pr>"));
		};
		expect(told(seven, "PR 7")).toEqual([
			"owner: /answer <id> 2",
			'otto: Answered Needs you <id> with option 2, "Wait on <pr>". Otto carries on with it.',
		]);
		expect(told(eight, "PR 8")).toEqual(told(seven, "PR 7"));
	});

	it("resolves the same request again, on another link too, to the first outcome, and resumes once", async () => {
		const { conversation, raise, carriesOn, calls, connect } = await setup();
		const id = await raise("unsure PR 7");
		const first = { result: "answered", option: 1, text: "Merge PR 7" };
		// Sent twice at once, as by a client that gave up waiting.
		expect(await Promise.all([answer(conversation, id, "1", "tap-1"), answer(conversation, id, "1", "tap-1")])).toEqual(
			[first, first],
		);
		await carriesOn(id);
		const before = calls.count;
		const again = (await connect()).conversation;
		expect(await answer(again, id, "1", "tap-1")).toEqual(first);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(before);
		expect(await carriesOn(id)).toHaveLength(1);
		expect(texts(conversation).filter((line) => line === `owner: /answer ${id} 1`)).toHaveLength(1);
		// A request ID names one answer to one Needs you: used for another, it is a new answer.
		const eight = await raise("unsure PR 8");
		expect(await answer(conversation, eight, "2", "tap-1")).toEqual({
			result: "answered",
			option: 2,
			text: "Wait on PR 8",
		});
	});

	it("says when an answer changes nothing, and resumes nothing", async () => {
		const { conversation, raise, carriesOn, calls } = await setup();
		const id = await raise("unsure PR 7");
		const before = calls.count;
		expect(await answer(conversation, "nope", "1")).toEqual({ result: "not_found" });
		for (const words of ["3", "0", "-1", "  "]) {
			expect(await answer(conversation, id, words)).toEqual({ result: "invalid" });
		}
		expect(conversation.needsYou.value.map((item) => item.id)).toEqual([id]);
		expect(calls.count).toBe(before);
		await answer(conversation, id, "1");
		await carriesOn(id);
		const after = calls.count;
		expect(await answer(conversation, id, "2")).toEqual({ result: "already_answered" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(after);
		expect(await carriesOn(id)).toEqual([`otto: Carrying on with Needs you ${id}: option 1, "Merge PR 7"`]);
	});

	it("isn't seen by a client built before it (version 3), which answers by typing", async () => {
		const { client, raise, carriesOn } = await setup();
		const old = await client.get(ConversationV3, {}, context);
		cleanup.push(async () => old.release());
		const id = await raise("write a.txt: [disagree]");
		await until(
			() => old.needsYou.value.map((item) => item.id),
			(ids) => ids[0] === id,
		);
		expect(old.runningTools.value).toEqual([]);
		expect("gatedCalls" in old || "answerNeedsYou" in old).toBe(false);
		await old.say({ text: `/answer ${id} 2`, waitForAnswer: true }, context);
		await carriesOn(id);
		await until(
			() => old.needsYou.value,
			(items) => items.length === 0,
		);
	});

	const dismiss = (
		conversation: Reference<typeof Conversation>,
		needsYou: string[],
		requestId: string = crypto.randomUUID(),
	) => conversation.dismissNeedsYou({ needsYou, requestId }, context);
	const statuses = async (conversation: Reference<typeof Conversation>, ...needsYou: string[]) =>
		(await conversation.needsYouStatus({ needsYou }, context)).map(({ status }) => status);
	const openIds = (conversation: Reference<typeof Conversation>) => conversation.needsYou.value.map(({ id }) => id);

	it("dismisses exactly the named items, on every client, and says what each came to", async () => {
		const { conversation, connect, raise, carriesOn, calls, file } = await setup();
		const other = (await connect()).conversation;
		const gated = await raise("write a.txt: [disagree]");
		const seven = await raise("unsure PR 7");
		const eight = await raise("unsure PR 8");
		await answer(conversation, eight, "2");
		await carriesOn(eight);
		const confirmed = [gated, eight, "nope", seven, gated];
		// Raised after the owner saw the list, before the call: not theirs to lose.
		const late = await raise("unsure PR 9");
		const before = calls.count;
		expect(await dismiss(conversation, confirmed)).toEqual([
			{ needsYou: gated, result: "dismissed" },
			{ needsYou: eight, result: "already_answered", answer: { option: 2, text: "Wait on PR 8" } },
			{ needsYou: "nope", result: "not_found" },
			{ needsYou: seven, result: "dismissed" },
		]);
		for (const client of [conversation, other]) {
			await until(
				() => [openIds(client), client.needsYouAsked.value.map(({ needsYou }) => needsYou), client.gatedCalls.value],
				(seen) => JSON.stringify(seen) === JSON.stringify([[late], [late], []]),
			);
			const line = `owner: /dismiss ${gated} ${eight} nope ${seven}`;
			const lines = await until(
				() => texts(client),
				(seen) => seen.includes(line),
			);
			const reply = lines[lines.indexOf(line) + 1];
			expect(reply).toContain(`otto: Dismissed Needs you ${gated}. Nothing was answered or run.\n`);
			expect(reply).toContain(`\nDismissed Needs you ${seven}. Nothing was answered or run.`);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(before);
		expect(file("a.txt")).toBeUndefined();
	});

	it("leaves an item raised while the dismissal is on its way open", async () => {
		const { conversation, otto, raise } = await setup();
		const seven = await raise("unsure PR 7");
		const [results] = await Promise.all([
			dismiss(conversation, [seven]),
			otto.say({ sayId: toSayId("s-late"), text: "unsure PR 8" }),
		]);
		expect(results).toEqual([{ needsYou: seven, result: "dismissed" }]);
		const [open] = await until(
			() => conversation.needsYou.value,
			(items) => items.length === 1 && items[0]?.id !== seven,
		);
		expect(open?.decision).toBe("What to do about PR 8?");
	});

	it("gives the same dismissal again its first results, in any order, and another request its own", async () => {
		const { conversation, connect, raise } = await setup();
		const seven = await raise("unsure PR 7");
		const eight = await raise("unsure PR 8");
		const first = [
			{ needsYou: seven, result: "dismissed" },
			{ needsYou: eight, result: "dismissed" },
		];
		const both = [dismiss(conversation, [seven, eight], "tap-1"), dismiss(conversation, [seven, eight], "tap-1")];
		expect(await Promise.all(both)).toEqual([first, first]);
		const again = (await connect()).conversation;
		expect(await dismiss(again, [eight, seven], "tap-1")).toEqual(first);
		const dismissals = () => texts(again).filter((line) => line.startsWith("owner: /dismiss"));
		expect(dismissals()).toEqual([`owner: /dismiss ${seven} ${eight}`]);
		// The request ID names one dismissal of these items: for other items it is another.
		expect(await dismiss(again, [seven], "tap-1")).toEqual([{ needsYou: seven, result: "already_dismissed" }]);
		await expect(dismiss(again, [])).rejects.toThrow();
	});

	it("says where an item stands, also when its lines are out of the window", async () => {
		const { conversation, connect, raise, carriesOn, say } = await setup();
		const seven = await raise("unsure PR 7");
		const eight = await raise("unsure PR 8");
		const nine = await raise("unsure PR 9");
		await dismiss(conversation, [seven]);
		await answer(conversation, eight, "1");
		await carriesOn(eight);
		// The window holds 50 entries at least, and more before it is trimmed.
		for (let i = 0; i < 150; i++) await say("/needs");
		// A client that connects now gets the window alone.
		const fresh = (await connect()).conversation;
		expect(texts(fresh).filter((line) => line.includes(seven) || line.includes(eight))).toEqual([]);
		expect(await fresh.needsYouStatus({ needsYou: [nine, seven, "nope", eight] }, context)).toEqual([
			{ needsYou: nine, status: "open" },
			{ needsYou: seven, status: "dismissed" },
			{ needsYou: "nope", status: "not_found" },
			{ needsYou: eight, status: "answered", answer: { option: 1, text: "Merge PR 8" } },
		]);
	});

	it.each([4, 5])("does not record a late answer from a version %i client after dismissal", async (version) => {
		const { conversation, client, connect, raise, carriesOn, calls } = await setup();
		const old =
			version === 4 ? await client.get(ConversationV4, {}, context) : await client.get(ConversationV5, {}, context);
		cleanup.push(async () => old.release());
		expect("dismissNeedsYou" in old || "needsYouStatus" in old).toBe(false);
		const seven = await raise("unsure PR 7");
		const eight = await raise("unsure PR 8");
		await dismiss(conversation, [seven]);
		await until(
			() => old.needsYou.value.map(({ id }) => id),
			(ids) => ids.length === 1 && ids[0] === eight,
		);
		const before = calls.count;
		const lines = conversation.entries.value;
		expect(lines.at(-2)?.text).toBe(`/dismiss ${seven}`);
		// Each a fresh request: neither is recorded.
		const late = (requestId: string) => ({ needsYou: seven, answer: "1", requestId });
		expect(await old.answerNeedsYou(late(`tap-v${version}`), context)).toEqual({ result: "already_answered" });
		expect(await conversation.answerNeedsYou(late("tap-v6"), context)).toEqual({ result: "dismissed" });
		expect(await statuses(conversation, seven)).toEqual(["dismissed"]);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(before);
		expect(conversation.entries.value).toEqual(lines);
		expect((await connect()).conversation.entries.value).toEqual(lines);
		// The older client keeps working, its own answers included.
		expect(await old.answerNeedsYou({ needsYou: eight, answer: "2", requestId: "tap-2" }, context)).toEqual({
			result: "answered",
			option: 2,
			text: "Wait on PR 8",
		});
		await carriesOn(eight);
	});
});

describe("an image over Chord", () => {
	it("shows as a line with a marker and its note to a client built before it (version 4)", async () => {
		const { client, conversation } = await linked();
		const old = await client.get(ConversationV4, {}, context);
		cleanup.push(async () => old.release());
		const image = new Uint8Array(readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
		const request = { image, type: "image/png", note: "look", requestId: "one" };
		expect(await conversation.sayImage(request, context)).toEqual({ result: "said" });
		const lines = await until(
			() => old.entries.value,
			(entries) => entries.length === 2,
		);
		expect(lines[0]).toEqual({ id: expect.any(String), who: "owner", text: "[image] look" });
		expect("images" in old || "sayImage" in old || "readImage" in old).toBe(false);
		const v5 = await client.get(ConversationV5, {}, context);
		cleanup.push(async () => v5.release());
		const [photo] = await until(
			() => v5.images.value,
			(images) => images.length === 1,
		);
		expect(photo?.line).toBe(lines[0]?.id);
		expect((await v5.readImage({ line: photo?.line ?? "" }, context)).result).toBe("image");
	});
});

describe("the time of each line", () => {
	/** The Harness clock, years ahead of the real one: a time on it can't be mistaken for the current time. */
	const START = Date.parse("2040-01-02T03:04:05.678Z");
	const ticketOf = (n: number) => ({
		key: `geut-otto-${n}-0badc0de`,
		displayRef: `geut/otto#${n}`,
		title: `Ticket ${n}`,
		stage: "work",
		status: "waiting_for_user",
		statusReason: null,
		needsUser: true,
		progress: { done: 0, total: 1, current: null },
		updatedAt: "2026-12-18T10:00:00.000Z",
	});
	const identity = (n: number) => n.toString(16).padStart(64, "0");
	const question = (n: number): JudgmentEvent => ({
		revision: n,
		ticket: ticketOf(n).key,
		kind: "question",
		identity: identity(n),
		data: {
			ticket: ticketOf(n),
			attention: [{ kind: "agent_question", status: "open", question: "USD or tokens?" }],
			runs: [],
			moreRuns: false,
			newerRuns: false,
		},
		readAt: Date.now(),
	});

	/** Otto on clocks the test moves; `added` runs a step on a Harness clock of its own and resolves to its new lines. */
	const setup = async (options: Parameters<typeof echoModels>[0] = {}, more: Partial<OttoOptions> = {}) => {
		const clock = { harness: START, day: Date.parse("2026-12-21T09:00:00.000Z") };
		const held = await linked(options, undefined, undefined, {
			harnessNow: () => clock.harness,
			now: () => clock.day,
			...more,
		});
		const { conversation } = held;
		const added = async (count: number, step: () => Promise<unknown>) => {
			clock.harness += 60_000;
			const known = conversation.entries.value.length;
			await step();
			const lines = await until(
				() => conversation.entries.value.slice(known),
				(seen) => seen.length === count && !conversation.answering.value,
			);
			return { lines, now: clock.harness };
		};
		return { ...held, clock, added };
	};

	it("is its message's, for the owner's lines and images and for Otto's replies", async () => {
		const { conversation, added } = await setup();
		const before = Date.now();
		const said = await added(2, () => conversation.say({ text: "hello", waitForAnswer: true }, context));
		expect(said.lines[0]).toMatchObject({ who: "owner", text: "hello", at: said.now });
		// A model's message is stamped by its provider's client, on the real clock.
		expect(said.lines[1]).toMatchObject({ who: "otto", text: 'heard "hello" (line 1)', at: expect.any(Number) });
		expect(said.lines[1]?.at).toBeGreaterThanOrEqual(before);
		expect(said.lines[1]?.at).toBeLessThanOrEqual(Date.now());

		const image = new Uint8Array(readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
		const shown = await added(2, () =>
			conversation.sayImage({ image, type: "image/png", note: "look", requestId: "one" }, context),
		);
		expect(shown.lines[0]).toMatchObject({ who: "owner", text: "look", image: true, at: shown.now });
	});

	it("is when Otto wrote it, for a Factory update, a Needs you and a Digest", async () => {
		const { otto, conversation, clock, added } = await setup({ toolCalls: [ASK] });
		const update = await added(1, () =>
			otto.refreshView({
				readAt: Date.now(),
				agents: [],
				tickets: [{ ...ticketOf(1), waiting: { kind: "question", identity: identity(1), question: "A?" } }],
			}),
		);
		expect(update.lines[0]).toMatchObject({ who: "otto", at: update.now });
		expect(update.lines[0]?.text).toContain("geut/otto#1");

		const asked = await added(3, () => conversation.say({ text: "unsure PR 7", waitForAnswer: true }, context));
		const needsYou = asked.lines.find(({ text }) => text.startsWith("[Needs you "));
		expect(needsYou).toMatchObject({ who: "otto", at: asked.now });

		await added(2, () => conversation.say({ text: "/digest daily 09:00 UTC", waitForAnswer: true }, context));
		clock.day = Date.parse("2026-12-22T09:00:00.000Z");
		const digest = await added(1, () => otto.digestIfDue());
		expect(digest.lines[0]).toMatchObject({ who: "otto", at: digest.now });
		expect(digest.lines[0]?.text).toContain("Digest");
	});

	it("is that of the line a judgment event's post is shown at: its last words, or the event without any", async () => {
		const { otto, added } = await setup({ failLines: /^A judgment event from the factory on ticket geut\/otto#2/ });
		const before = Date.now();
		const worded = await added(1, () => otto.judge(question(1)));
		expect(worded.lines[0]?.text).toMatch(/^\[Ticket geut\/otto#1 .*\]\nSuggestion: /);
		expect(worded.lines[0]?.at).toBeGreaterThanOrEqual(before);
		expect(worded.lines[0]?.at).toBeLessThanOrEqual(Date.now());
		const wordless = await added(1, () => otto.judge(question(2)));
		expect(wordless.lines[0]?.text).toMatch(/^\[Ticket geut\/otto#2 /);
		expect(wordless.lines[0]?.at).toBe(wordless.now);
	});

	it("is shared by an owner command, Otto's reply and its notice, and is on a held judgment event", async () => {
		const { otto, conversation, added } = await setup();
		await added(2, () => conversation.say({ text: "hello", waitForAnswer: true }, context));
		const command = await added(3, () => conversation.say({ text: "/budget 1", waitForAnswer: true }, context));
		expect(command.lines.map(({ who, at }) => ({ who, at }))).toEqual([
			{ who: "owner", at: command.now },
			{ who: "otto", at: command.now },
			{ who: "otto", at: command.now },
		]);
		expect(command.lines[2]?.text).toMatch(/^Otto reached today's budget/);
		const heldBack = await added(1, () => otto.judge(question(1)));
		expect(heldBack.lines[0]?.text).toContain("Held for today's budget");
		expect(heldBack.lines[0]?.at).toBe(heldBack.now);
	});

	it("is on the budget notice Otto posts by itself", async () => {
		const { conversation, added } = await setup({}, { dailyBudgetTokens: 1 });
		const { lines, now } = await added(3, () => conversation.say({ text: "hello", waitForAnswer: true }, context));
		expect(lines[2]?.text).toMatch(/^Otto reached today's budget/);
		expect(lines[2]?.at).toBe(now);
	});

	it("is absent, never the current time, for entries stored without one", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-conversation-")), "otto.sqlite");
		const storage = (await openNodeSqliteStorage(file)) as Storage;
		const headline = "[Ticket geut/otto#1 is ready for handoff.]";
		const stored: Array<[kind: string, data: JsonObject]> = [
			["otto.awareness-update", { text: "an update", readAt: START }],
			["otto.budget-notice", { text: "a notice" }],
			["otto.command", { text: "/budget", reply: "a reply", notice: "its notice" }],
			["otto.digest", { text: "a Digest" }],
			["otto.judgment-held", { revision: 1, ticket: "t", kind: "handoff", headline }],
			["otto.needs-you", { id: "1a2b3c4d", decision: "Merge?", options: ["Yes", "No"], reasoning: "Green." }],
		];
		const harness = await Harness.open(storage, { models: echoModels(), registry: createRegistry() }, context);
		const root = await harness.root(context, { agent: { model: ECHO_MODEL } });
		for (const [kind, data] of stored) {
			await root.commit((tx) => root.admit(tx, { type: "write", entry: { kind, data } }), context);
		}
		await harness.close(context);

		const { conversation } = await setup({}, { storage: (await openNodeSqliteStorage(file)) as Storage });
		const lines = await until(
			() => conversation.entries.value,
			(seen) => seen.length === 8,
		);
		expect(lines.filter((line) => "at" in line)).toEqual([]);
	});

	it("isn't seen by clients built before it (versions 1 to 6), whose lines are otherwise the same", async () => {
		const { client, conversation, added } = await setup();
		const image = new Uint8Array(readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
		await added(2, () => conversation.sayImage({ image, type: "image/png", requestId: "one" }, context));
		const { lines } = await added(2, () => conversation.say({ text: "/budget", waitForAnswer: true }, context));
		expect(lines.every(({ at }) => at !== undefined)).toBe(true);
		const untimed = conversation.entries.value.map(({ at: _, ...line }) => line);
		const textOnly = untimed.map(({ image: marked, ...line }) => (marked ? { ...line, text: "[image]" } : line));
		for (const [contract, expected] of [
			[ConversationV1, textOnly],
			[ConversationV2, textOnly],
			[ConversationV3, textOnly],
			[ConversationV4, textOnly],
			[ConversationV5, untimed],
			[ConversationV6, untimed],
		] as const) {
			const old = await client.get(contract as typeof ConversationV1, {}, context);
			cleanup.push(async () => old.release());
			expect(old.entries.value).toStrictEqual(expected);
		}
	});
});
