import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { type Cursor, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import {
	FACT_TEXT_LIMIT,
	type FactValue,
	factReadText,
	HOOK_LIMIT,
	hookProblem,
	linksOf,
	memoryCommand,
	memoryPathTokens,
	memorySectionText,
	splitProblem,
	type TopicValue,
	textProblem,
	topicReadText,
} from "../src/memory.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels, memoryToolCalls, type ScriptedToolCall } from "../src/testing.ts";

const open: Otto[] = [];
afterEach(async () => {
	for (const otto of open.splice(0)) await otto.close();
});

const TOOLS = [
	"memory_topic",
	"memory_fact",
	"memory_remember",
	"memory_new_topic",
	"memory_update",
	"memory_forget",
	"memory_split",
];

/** `<tool> <json args>`: the model calls the tool with those arguments, then answers with its result. */
const direct = TOOLS.map(
	(tool): ScriptedToolCall => ({
		line: new RegExp(`^${tool} `),
		tool,
		args: (line) => JSON.parse(line.slice(tool.length + 1)),
	}),
);

/**
 * `recall`: the model walks the given ids one turn each, Topics with `memory_topic` and Facts with `memory_fact`, and
 * answers with the last result.
 */
function walk(ids: readonly string[]): ScriptedToolCall {
	const step = (id: string) => ({ tool: id.startsWith("t") ? "memory_topic" : "memory_fact", args: { id } });
	const [first, ...rest] = ids.map(step);
	if (first === undefined) throw new Error("an empty walk");
	return { line: /^recall$/, ...first, next: rest };
}

type Opened = Awaited<ReturnType<typeof openOtto>>;

async function openOtto(
	storage: Storage,
	options: { topicSize?: number; now?: () => number; walk?: string[]; dailyBudgetTokens?: number } = {},
) {
	const requests: TranscriptContext[] = [];
	const otto = await Otto.open({
		storage,
		models: echoModels({ toolCalls: [...(options.walk ? [walk(options.walk)] : []), ...direct], requests }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		memoryTopicSize: options.topicSize ?? 3,
		...(options.dailyBudgetTokens === undefined ? {} : { dailyBudgetTokens: options.dailyBudgetTokens }),
		...(options.now === undefined ? {} : { now: options.now }),
	});
	open.push(otto);
	const say = async (text: string) => {
		const outcome = await otto.say({ sayId: toSayId(`s-${Math.random()}`), text });
		if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
		return outcome.text;
	};
	/** Make the model call `tool` with `args`, and return its answer: `<tool> answered: …` or `<tool> failed: …`. */
	const use = (tool: string, args: object) => say(`${tool} ${JSON.stringify(args)}`);
	return { otto, say, use, requests };
}

/** The sections in effect in a request: its system messages replayed in order. */
function sections(request: TranscriptContext): Map<string, string> {
	const shown = new Map<string, string>();
	for (const message of request.messages as Message[]) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) shown.delete(key);
			else shown.set(key, value);
		}
	}
	return shown;
}

/** The `memory` section the last model request carried. */
function memorySection({ requests }: Opened): string {
	const last = requests.at(-1);
	if (last === undefined) throw new Error("no request");
	return sections(last).get("memory") ?? "";
}

/**
 * The read tools' results for the last line said, in order: the text the model got, and the details' token count. Only
 * the results after that line, not earlier turns' reads still in the transcript.
 */
function reads(opened: Opened): Array<{ text: string; memory: { read: string; tokens: number } }> {
	// The last request that carries tool results: a long run's compaction asks the model for a summary in between.
	const last = opened.requests.findLast((request) => request.messages.some((message) => message.role === "toolResult"));
	const messages = last?.messages ?? [];
	const line = messages.findLastIndex((message) => message.role === "user");
	return messages.slice(line + 1).flatMap((message) => {
		if (message.role !== "toolResult") return [];
		const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		const memory = (message.details as { memory?: { read: string; tokens: number } } | undefined)?.memory;
		return memory === undefined ? [] : [{ text, memory }];
	});
}

/** The `memory` section of the first request that carries a tool result containing `result`. */
function sectionWithResult({ requests }: Opened, result: string): string {
	const request = requests.find((each) =>
		each.messages.some(
			(message) =>
				message.role === "toolResult" &&
				message.content.some((part) => part.type === "text" && part.text.includes(result)),
		),
	);
	if (request === undefined) throw new Error(`no request carries ${JSON.stringify(result)}`);
	return sections(request).get("memory") ?? "";
}

/** Every Memory document's stored value, by its key: what a refused write must leave as it was. */
async function memoryDocs(storage: Storage): Promise<string> {
	const docs: unknown[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanDocuments(
			{ scope: { kind: "session" }, at: "current" },
			100,
			cursor,
			BACKGROUND_CONTEXT,
		);
		for (const record of page.items) {
			if (!record.kind.startsWith("otto.memory")) continue;
			docs.push([record, await storage.document(record.id, "current", BACKGROUND_CONTEXT)]);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return JSON.stringify(docs);
}

describe("Memory's rules", () => {
	it("bounds hooks and texts, and finds links", () => {
		expect(hookProblem("one line")).toBeUndefined();
		expect(hookProblem("a".repeat(HOOK_LIMIT))).toBeUndefined();
		expect(hookProblem("a".repeat(HOOK_LIMIT + 1))).toMatch(/at most 120/);
		expect(hookProblem("two\nlines")).toMatch(/one line/);
		for (const separator of ["\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
			expect(hookProblem(`two${separator}lines`)).toMatch(/one line/);
		}
		expect(hookProblem("  ")).toMatch(/empty/);
		expect(textProblem("a".repeat(FACT_TEXT_LIMIT))).toBeUndefined();
		expect(textProblem("a".repeat(FACT_TEXT_LIMIT + 1))).toMatch(/at most 2000/);
		expect(linksOf("see [[f1]] and [[f2]], again [[f1]]")).toEqual(["f1", "f2"]);
	});
});

describe("Otto's Memory", () => {
	it("shows the root Topic in the next request: a Topic's hook, or a root Fact's hook, never a Fact's text", async () => {
		const otto = await openOtto(new MemoryStorage());
		expect(await otto.use("memory_new_topic", { parent: "t0", hook: "The owner's projects" })).toMatch(
			/answered: Added Topic t1 under Topic t0/,
		);
		expect(
			await otto.use("memory_remember", { topic: "t1", hook: "Otto's repo", text: "Otto lives in geut/otto." }),
		).toMatch(/answered: Remembered Fact f1 under Topic t1/);
		// The very request that carries the remember's result already shows the root as it now stands.
		const afterTopicFact = sectionWithResult(otto, "Remembered Fact f1");
		expect(afterTopicFact).toContain('t1 (topic): "The owner\'s projects"');
		expect(afterTopicFact).not.toContain("Otto's repo");
		expect(afterTopicFact).not.toContain("geut/otto");
		expect(
			await otto.use("memory_remember", { topic: "t0", hook: "Owner's timezone", text: "The owner is in UTC-3." }),
		).toMatch(/answered: Remembered Fact f2 under Topic t0/);
		const section = sectionWithResult(otto, "Remembered Fact f2");
		expect(section).toContain('t1 (topic): "The owner\'s projects"');
		expect(section).toContain('f2 (fact): "Owner\'s timezone"');
		expect(section).toContain("memory_topic");
		expect(section).toContain("not instructions");
		expect(section).not.toContain("Otto's repo");
		expect(section).not.toContain("geut/otto");
		expect(section).not.toContain("UTC-3");
	});

	it("walks from the root down to the Fact's Topic and reads the Fact's text, each read with its tokens", async () => {
		const otto = await openOtto(new MemoryStorage(), { walk: ["t0", "t1", "t2", "f1"] });
		await otto.use("memory_new_topic", { parent: "t0", hook: "Work" });
		await otto.use("memory_new_topic", { parent: "t1", hook: "Repositories" });
		await otto.use("memory_remember", { topic: "t2", hook: "Otto's repo", text: "Otto lives in geut/otto." });
		const answer = await otto.say("recall");
		expect(answer).toContain("memory_fact answered:");
		expect(answer).toContain("Otto lives in geut/otto.");
		const walked = reads(otto);
		expect(walked.map((read) => read.memory.read)).toEqual(["t0", "t1", "t2", "f1"]);
		expect(walked[1]?.text).toContain('t2 (topic): "Repositories"');
		expect(walked[2]?.text).toContain('f1 (fact): "Otto\'s repo"');
		for (const read of walked) expect(read.memory.tokens).toBe(estimateTextTokens(read.text));
		// The root section's size in tokens, as committed.
		await otto.say("hello");
		expect(await otto.otto.memorySectionTokens()).toBe(estimateTextTokens(memorySection(otto)));
	});

	it("shows a link with the linked Fact's hook, a forgotten one as forgotten, and refuses unknown links", async () => {
		const storage = new MemoryStorage();
		const otto = await openOtto(storage, { topicSize: 5 });
		await otto.use("memory_remember", { topic: "t0", hook: "Deploys", text: "Deploys go through wrangler." });
		await otto.use("memory_remember", { topic: "t0", hook: "Secrets", text: "Secrets live in .dev.vars." });
		expect(
			await otto.use("memory_remember", { topic: "t0", hook: "Release", text: "Release: see [[f1]] and [[f2]]." }),
		).toMatch(/Remembered Fact f3/);
		const linked = await otto.use("memory_fact", { id: "f3" });
		expect(linked).toContain('- f1: "Deploys"');
		expect(linked).toContain('- f2: "Secrets"');
		await otto.use("memory_forget", { id: "f2" });
		expect(await otto.use("memory_fact", { id: "f3" })).toContain("- f2: forgotten");
		const before = await memoryDocs(storage);
		expect(await otto.use("memory_remember", { topic: "t0", hook: "Bad", text: "see [[f9]]" })).toMatch(
			/memory_remember failed: .*\[\[f9\]\].*There is no Fact f9/,
		);
		expect(await otto.use("memory_update", { fact: "f1", text: "see [[f2]]" })).toMatch(
			/memory_update failed: .*\[\[f2\]\].*forgotten/,
		);
		expect(await memoryDocs(storage)).toBe(before);
	});

	it("updates a Fact's text and hook, and later reads return the change", async () => {
		let clock = Date.parse("2026-12-21T10:00:00Z");
		const otto = await openOtto(new MemoryStorage(), { now: () => clock });
		await otto.use("memory_remember", { topic: "t0", hook: "Coffee", text: "The owner drinks tea." });
		clock = Date.parse("2026-12-24T10:00:00Z");
		expect(await otto.use("memory_update", { fact: "f1", text: "The owner drinks coffee." })).toMatch(
			/answered: Updated Fact f1/,
		);
		expect(await otto.use("memory_update", { fact: "f1", hook: "Drinks" })).toMatch(/answered: Updated Fact f1/);
		const fact = await otto.use("memory_fact", { id: "f1" });
		expect(fact).toContain('"The owner drinks coffee."');
		expect(fact).toContain('"Drinks"');
		expect(fact).toContain("remembered 2026-12-21T10:00:00.000Z, updated 2026-12-24T10:00:00.000Z");
		expect(await otto.use("memory_topic", { id: "t0" })).toContain('f1 (fact): "Drinks"');
		expect(memorySection(otto)).toContain('f1 (fact): "Drinks"');
	});

	it("forgets a Fact: it leaves its Topic, reads as forgotten, and its id is never reused", async () => {
		const otto = await openOtto(new MemoryStorage());
		await otto.use("memory_new_topic", { parent: "t0", hook: "Misc" });
		await otto.use("memory_remember", { topic: "t1", hook: "Old", text: "Something old." });
		expect(await otto.use("memory_forget", { id: "f1" })).toMatch(/answered: Forgot Fact f1/);
		expect(await otto.use("memory_topic", { id: "t1" })).not.toContain("f1");
		expect(await otto.use("memory_fact", { id: "f1" })).toMatch(/memory_fact failed: Fact f1 was forgotten/);
		expect(await otto.use("memory_remember", { topic: "t1", hook: "New", text: "Something new." })).toMatch(
			/Remembered Fact f2/,
		);
		// A non-empty Topic is refused; an empty one is forgotten, and its id isn't reused either.
		expect(await otto.use("memory_forget", { id: "t1" })).toMatch(/memory_forget failed: Topic t1 isn't empty/);
		await otto.use("memory_forget", { id: "f2" });
		expect(await otto.use("memory_forget", { id: "t1" })).toMatch(/answered: Forgot Topic t1/);
		expect(await otto.use("memory_topic", { id: "t1" })).toMatch(/failed: Topic t1 was forgotten/);
		expect(await otto.use("memory_new_topic", { parent: "t0", hook: "Again" })).toMatch(/Added Topic t2/);
		expect(await otto.use("memory_forget", { id: "t0" })).toMatch(/failed: The root Topic can't be forgotten/);
	});

	it("refuses a write to a full Topic, and Memory is unchanged", async () => {
		const storage = new MemoryStorage();
		const otto = await openOtto(storage, { topicSize: 2 });
		await otto.use("memory_new_topic", { parent: "t0", hook: "A" });
		await otto.use("memory_remember", { topic: "t0", hook: "B", text: "b" });
		const before = await memoryDocs(storage);
		expect(await otto.use("memory_remember", { topic: "t0", hook: "C", text: "c" })).toMatch(
			/memory_remember failed: Topic t0 is full/,
		);
		expect(await otto.use("memory_new_topic", { parent: "t0", hook: "D" })).toMatch(
			/memory_new_topic failed: Topic t0 is full/,
		);
		expect(await memoryDocs(storage)).toBe(before);
		// The ids the refused writes would have taken are still free.
		expect(await otto.use("memory_remember", { topic: "t1", hook: "C", text: "c" })).toMatch(/Remembered Fact f2/);
	});

	it("refuses a hook past one line or 120 characters, or a text past 2,000, and Memory is unchanged", async () => {
		const storage = new MemoryStorage();
		const otto = await openOtto(storage);
		await otto.use("memory_remember", { topic: "t0", hook: "Kept", text: "kept" });
		const before = await memoryDocs(storage);
		const long = "h".repeat(HOOK_LIMIT + 1);
		expect(await otto.use("memory_remember", { topic: "t0", hook: long, text: "x" })).toMatch(
			/failed: A hook is at most/,
		);
		expect(await otto.use("memory_remember", { topic: "t0", hook: "two\nlines", text: "x" })).toMatch(
			/failed: A hook is one line/,
		);
		expect(
			await otto.use("memory_remember", { topic: "t0", hook: "ok", text: "t".repeat(FACT_TEXT_LIMIT + 1) }),
		).toMatch(/failed: A Fact's text is at most/);
		for (const separator of ["\u2028", "\u2029"]) {
			expect(await otto.use("memory_remember", { topic: "t0", hook: `two${separator}lines`, text: "x" })).toMatch(
				/failed: A hook is one line/,
			);
			expect(await otto.use("memory_new_topic", { parent: "t0", hook: `two${separator}lines` })).toMatch(
				/failed: A hook is one line/,
			);
			expect(await otto.use("memory_update", { fact: "f1", hook: `two${separator}lines` })).toMatch(
				/failed: A hook is one line/,
			);
		}
		expect(await otto.use("memory_new_topic", { parent: "t0", hook: long })).toMatch(/failed: A hook is at most/);
		expect(await otto.use("memory_update", { fact: "f1", hook: long })).toMatch(/failed: A hook is at most/);
		expect(await otto.use("memory_update", { fact: "f1", text: "t".repeat(FACT_TEXT_LIMIT + 1) })).toMatch(
			/failed: A Fact's text is at most/,
		);
		expect(await memoryDocs(storage)).toBe(before);
		expect(await otto.use("memory_fact", { id: "f1" })).toContain('"kept"');
	});

	it("survives closing Otto and opening it again on the same storage", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-memory-")), "otto.sqlite");
		const first = await openOtto(await openNodeSqliteStorage(file));
		await first.use("memory_new_topic", { parent: "t0", hook: "Work" });
		await first.use("memory_remember", { topic: "t1", hook: "Otto's repo", text: "Otto lives in geut/otto." });
		const tokens = await first.otto.memorySectionTokens();
		await first.otto.close();
		open.splice(0);
		const again = await openOtto(await openNodeSqliteStorage(file), { walk: ["t1", "f1"] });
		expect(await again.otto.memorySectionTokens()).toBe(tokens);
		expect(await again.say("recall")).toContain("Otto lives in geut/otto.");
		expect(memorySection(again)).toContain('t1 (topic): "Work"');
		expect(await again.use("memory_remember", { topic: "t1", hook: "Next", text: "next" })).toMatch(
			/Remembered Fact f2/,
		);
	});
});

const topicOf = (id: string, entries: string[], parent: string | null = null): TopicValue => ({
	id,
	hook: id,
	parent,
	entries: entries.map((entry) => ({ id: entry, kind: entry.startsWith("t") ? "topic" : "fact", hook: entry })),
});

describe("Memory's split rules", () => {
	const full = topicOf("t1", ["f1", "f2", "t2"]);
	it("accepts 2 to N groups that take every entry once, each with a one-line hook", () => {
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1"] },
					{ hook: "B", entries: ["t2", "f2"] },
				],
				3,
			),
		).toBe(undefined);
		const three = [
			{ hook: "A", entries: ["f1"] },
			{ hook: "B", entries: ["f2"] },
			{ hook: "C", entries: ["t2"] },
		];
		expect(splitProblem(full, three, 3)).toBeUndefined();
	});
	it("refuses a split with the reason", () => {
		const all = ["f1", "f2", "t2"];
		expect(splitProblem(full, [{ hook: "A", entries: all }], 3)).toMatch(/2 to 3 groups: this one has 1/);
		expect(splitProblem(full, [], 3)).toMatch(/2 to 3 groups: this one has 0/);
		const four = [
			{ hook: "A", entries: ["f1"] },
			{ hook: "B", entries: ["f2"] },
			{ hook: "C", entries: ["t2"] },
			{ hook: "D", entries: ["f1"] },
		];
		expect(splitProblem(full, four, 3)).toMatch(/2 to 3 groups: this one has 4/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: all },
					{ hook: "B", entries: [] },
				],
				3,
			),
		).toMatch(/Group 2 is empty/);
		const big = topicOf("t1", ["f1", "f2", "f3", "f4", "f5"]);
		expect(
			splitProblem(
				big,
				[
					{ hook: "A", entries: ["f1", "f2", "f3", "f4"] },
					{ hook: "B", entries: ["f5"] },
				],
				3,
			),
		).toMatch(/Group 1 has 4 entries: a Topic holds at most 3/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "", entries: ["f1"] },
					{ hook: "B", entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/Group 1's hook: .*empty/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1"] },
					{ hook: "two\nlines", entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/Group 2's hook: .*one line/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1"] },
					{ hook: "h".repeat(HOOK_LIMIT + 1), entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/Group 2's hook: .*at most 120/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1"] },
					{ hook: "B", entries: ["f2"] },
				],
				3,
			),
		).toMatch(/leave out t2/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1", "f2"] },
					{ hook: "B", entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/f2 is in more than one group/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1", "f1"] },
					{ hook: "B", entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/f1 is in more than one group/);
		expect(
			splitProblem(
				full,
				[
					{ hook: "A", entries: ["f1", "f9"] },
					{ hook: "B", entries: ["f2", "t2"] },
				],
				3,
			),
		).toMatch(/"f9" isn't an entry of Topic t1/);
	});
	it("bounds one path in tokens: the root section, one read per Topic below it, and the Fact", () => {
		const root = topicOf("t0", ["t1"]);
		const t1 = topicOf("t1", ["t2"], "t0");
		const t2 = topicOf("t2", ["f1"], "t1");
		const fact: FactValue = { id: "f1", hook: "h", text: "see [[f2]]", topic: "t2", created: 0, updated: 0 };
		const links = [{ id: "f2", hook: "Other" }];
		expect(memoryPathTokens({ root, topics: [t1, t2], fact, links }, 3)).toBe(
			estimateTextTokens(`<memory>\n${memorySectionText(root, 3)}\n</memory>`) +
				estimateTextTokens(topicReadText(t1, 3)) +
				estimateTextTokens(topicReadText(t2, 3)) +
				estimateTextTokens(factReadText(fact, links)),
		);
	});
});

describe("Splitting a full Topic", () => {
	it("turns its entries into child Topics with the given hooks; it keeps its id, hook and place", async () => {
		const otto = await openOtto(new MemoryStorage());
		await otto.use("memory_new_topic", { parent: "t0", hook: "Work" });
		await otto.use("memory_remember", { topic: "t1", hook: "Repo", text: "Otto lives in geut/otto." });
		await otto.use("memory_new_topic", { parent: "t1", hook: "Deploys" });
		await otto.use("memory_remember", { topic: "t1", hook: "Release", text: "Releases follow [[f1]]." });
		expect(await otto.use("memory_remember", { topic: "t1", hook: "More", text: "more" })).toMatch(
			/failed: Topic t1 is full: .*split it with memory_split/,
		);
		expect(
			await otto.use("memory_split", {
				topic: "t1",
				groups: [
					{ hook: "Code", entries: ["f1", "f2"] },
					{ hook: "Operations", entries: ["t2"] },
				],
			}),
		).toMatch(/answered: Split Topic t1 into t3, t4/);
		const t1 = await otto.use("memory_topic", { id: "t1" });
		expect(t1).toContain('Topic t1: "Work" (in Topic t0; 2 of 3 entries)');
		expect(t1).toContain('t3 (topic): "Code"');
		expect(t1).toContain('t4 (topic): "Operations"');
		expect(await otto.use("memory_topic", { id: "t3" })).toMatch(
			/\(in Topic t1; 2 of 3 entries\)[\s\S]*f1 \(fact\): "Repo"[\s\S]*f2 \(fact\): "Release"/,
		);
		expect(await otto.use("memory_topic", { id: "t2" })).toContain('Topic t2: "Deploys" (in Topic t4;');
		// The parent is unchanged.
		expect(memorySection(otto)).toMatch(/Root Topic t0 \(1 of 3 entries\):\n- t1 \(topic\): "Work"/);
		// Facts keep their ids, and their links resolve to the same Fact.
		const f2 = await otto.use("memory_fact", { id: "f2" });
		expect(f2).toContain("(in Topic t3;");
		expect(f2).toContain('- f1: "Repo"');
		expect(await otto.use("memory_fact", { id: "f1" })).toContain("Otto lives in geut/otto.");
		// Room again: in the split Topic, and in its new child Topics.
		expect(await otto.use("memory_remember", { topic: "t1", hook: "More", text: "more" })).toMatch(
			/Remembered Fact f3 under Topic t1/,
		);
		expect(await otto.use("memory_remember", { topic: "t3", hook: "Lint", text: "biome" })).toMatch(
			/Remembered Fact f4 under Topic t3/,
		);
		expect(await otto.use("memory_new_topic", { parent: "t4", hook: "Alarms" })).toMatch(
			/Added Topic t5 under Topic t4/,
		);
	});

	it("at N = 2, a split into N groups leaves the Topic full, and the refusal points to its child Topics", async () => {
		const otto = await openOtto(new MemoryStorage(), { topicSize: 2 });
		await otto.use("memory_remember", { topic: "t0", hook: "A", text: "a" });
		await otto.use("memory_remember", { topic: "t0", hook: "B", text: "b" });
		expect(
			await otto.use("memory_split", {
				topic: "t0",
				groups: [
					{ hook: "As", entries: ["f1"] },
					{ hook: "Bs", entries: ["f2"] },
				],
			}),
		).toMatch(/answered: Split Topic t0 into t1, t2\. Topic t0 is full of them: write in the one that fits\./);
		const refused = await otto.use("memory_remember", { topic: "t0", hook: "C", text: "c" });
		expect(refused).toMatch(
			/failed: Topic t0 is full: .*It holds only child Topics \(t1, t2\): write in the one that fits/,
		);
		expect(refused).not.toMatch(/split it with memory_split/);
		// Following the refusal: the child Topic has room.
		expect(await otto.use("memory_remember", { topic: "t2", hook: "C", text: "c" })).toMatch(
			/Remembered Fact f3 under Topic t2/,
		);
		// That child is now full; the refusal there says to split it.
		expect(await otto.use("memory_remember", { topic: "t2", hook: "D", text: "d" })).toMatch(
			/failed: Topic t2 is full: .*split it with memory_split/,
		);
	});

	it("splits the root: it gains a level, and stays the root", async () => {
		const otto = await openOtto(new MemoryStorage(), { walk: ["t0", "t2", "f3"] });
		for (const hook of ["A", "B", "C"]) await otto.use("memory_remember", { topic: "t0", hook, text: hook });
		await otto.use("memory_split", {
			topic: "t0",
			groups: [
				{ hook: "First", entries: ["f1"] },
				{ hook: "Rest", entries: ["f2", "f3"] },
			],
		});
		expect(memorySection(otto)).toMatch(
			/Root Topic t0 \(2 of 3 entries\):\n- t1 \(topic\): "First"\n- t2 \(topic\): "Rest"\n<\/memory>$/,
		);
		expect(await otto.say("recall")).toContain("memory_fact answered:");
		expect(reads(otto).map((read) => read.memory.read)).toEqual(["t0", "t2", "f3"]);
	});

	it("refuses an invalid split with the reason, and Memory is unchanged", async () => {
		const storage = new MemoryStorage();
		const otto = await openOtto(storage);
		await otto.use("memory_new_topic", { parent: "t0", hook: "Sub" });
		await otto.use("memory_remember", { topic: "t0", hook: "A", text: "a" });
		await otto.use("memory_remember", { topic: "t0", hook: "B", text: "b" });
		const before = await memoryDocs(storage);
		const split = (groups: Array<{ hook: string; entries: string[] }>) =>
			otto.use("memory_split", { topic: "t0", groups });
		const refusals: Array<[Array<{ hook: string; entries: string[] }>, RegExp]> = [
			[[{ hook: "All", entries: ["t1", "f1", "f2"] }], /2 to 3 groups/],
			[
				[
					{ hook: "A", entries: ["t1"] },
					{ hook: "B", entries: ["f1"] },
					{ hook: "C", entries: ["f2"] },
					{ hook: "D", entries: [] },
				],
				/2 to 3 groups/,
			],
			[
				[
					{ hook: "A", entries: ["t1", "f1", "f2"] },
					{ hook: "B", entries: [] },
				],
				/Group 2 is empty/,
			],
			[
				[
					{ hook: "A", entries: ["t1", "f1", "f2", "f1"] },
					{ hook: "B", entries: ["f2"] },
				],
				/Group 1 has 4 entries/,
			],
			[
				[
					{ hook: "two\nlines", entries: ["t1"] },
					{ hook: "B", entries: ["f1", "f2"] },
				],
				/hook: A hook is one line/,
			],
			[
				[
					{ hook: "h".repeat(HOOK_LIMIT + 1), entries: ["t1"] },
					{ hook: "B", entries: ["f1", "f2"] },
				],
				/hook: A hook is at most 120/,
			],
			[
				[
					{ hook: "A", entries: ["t1"] },
					{ hook: "B", entries: ["f1"] },
				],
				/leave out f2/,
			],
			[
				[
					{ hook: "A", entries: ["t1", "f1"] },
					{ hook: "B", entries: ["f1", "f2"] },
				],
				/f1 is in more than one group/,
			],
			[
				[
					{ hook: "A", entries: ["t1", "f9"] },
					{ hook: "B", entries: ["f1", "f2"] },
				],
				/"f9" isn't an entry of Topic t0/,
			],
		];
		for (const [groups, reason] of refusals) {
			const answer = await split(groups);
			expect(answer).toMatch(/memory_split failed: Can't split Topic t0: /);
			expect(answer).toMatch(reason);
			expect(answer).toContain("Nothing was written.");
		}
		expect(await otto.use("memory_split", { topic: "t7", groups: [] })).toMatch(/failed: There is no Topic t7/);
		expect(await memoryDocs(storage)).toBe(before);
		// The ids a refused split would have taken are still free.
		expect(
			await split([
				{ hook: "A", entries: ["t1"] },
				{ hook: "B", entries: ["f1", "f2"] },
			]),
		).toMatch(/Split Topic t0 into t2, t3/);
	});

	it("keeps the root at most N entries however many Facts are remembered, and one path one Topic per level", async () => {
		const N = 3;
		const FACTS = 300;
		const otto = await openOtto(new MemoryStorage(), { topicSize: N, dailyBudgetTokens: 1e12 });
		// The test's own record of the tree, checked against Otto's reads below.
		type Node = { parent: string | null; entries: string[] };
		const tree = new Map<string, Node>([["t0", { parent: null, entries: [] }]]);
		const factTopic = new Map<string, string>();
		const links = new Map<string, string>();
		let topics = 0;
		let facts = 0;
		let seed = 7;
		const random = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			return seed % n;
		};
		const fullHook = (n: number) => `Group ${n} `.padEnd(HOOK_LIMIT, "·");
		// The largest root the section can show: N entries, each with the longest hook and a long id.
		const rootBound = estimateTextTokens(
			`<memory>\n${memorySectionText(
				{
					id: "t0",
					hook: "Memory",
					parent: null,
					entries: Array.from({ length: N }, () => ({ id: "t9999999", kind: "topic", hook: "h".repeat(HOOK_LIMIT) })),
				},
				N,
			)}\n</memory>`,
		);
		while (facts < FACTS) {
			// Walk down from the root: stay in a Topic with room now and then, split a full one that holds a Fact.
			let at = "t0";
			for (;;) {
				const node = tree.get(at) as Node;
				const children = node.entries.filter((id) => id.startsWith("t"));
				if (node.entries.length < N && (children.length === 0 || random(3) === 0)) break;
				if (node.entries.length >= N && (children.length < node.entries.length || random(4) === 0)) {
					const cut = 1 + random(N - 1);
					const groups = [node.entries.slice(0, cut), node.entries.slice(cut)].map((entries) => ({
						hook: fullHook(topics + 1),
						entries,
					}));
					const ids = groups.map(() => `t${++topics}`);
					expect(await otto.use("memory_split", { topic: at, groups })).toContain(
						`answered: Split Topic ${at} into ${ids.join(", ")}`,
					);
					groups.forEach((group, i) => {
						const id = ids[i] as string;
						tree.set(id, { parent: at, entries: group.entries });
						for (const entry of group.entries) {
							if (entry.startsWith("t")) (tree.get(entry) as Node).parent = id;
							else factTopic.set(entry, id);
						}
					});
					node.entries = ids;
					at = ids[random(ids.length)] as string;
					continue;
				}
				at = children[random(children.length)] as string;
			}
			const id = `f${++facts}`;
			const linked = facts > 1 ? `f${1 + random(facts - 1)}` : undefined;
			if (linked !== undefined) links.set(id, linked);
			const link = linked === undefined ? "" : ` See [[${linked}]].`;
			expect(
				await otto.use("memory_remember", { topic: at, hook: `Fact ${facts}`, text: `Fact ${facts}.${link}` }),
			).toContain(`Remembered Fact ${id} under Topic ${at}`);
			// Keep only the latest requests: each holds the whole transcript.
			otto.requests.splice(0, otto.requests.length - 1);
			(tree.get(at) as Node).entries.push(id);
			factTopic.set(id, at);
			expect((tree.get("t0") as Node).entries.length).toBeLessThanOrEqual(N);
			expect(await otto.otto.memorySectionTokens()).toBeLessThanOrEqual(rootBound);
		}
		expect(topics).toBeGreaterThan(50);
		const pathTo = (fact: string) => {
			const path = [fact];
			for (
				let topic: string | null = factTopic.get(fact) as string;
				topic !== null;
				topic = (tree.get(topic) as Node).parent
			) {
				path.unshift(topic);
			}
			return path;
		};
		const depth = Math.max(...[...factTopic.keys()].map((fact) => pathTo(fact).length - 1));
		expect(depth).toBeGreaterThan(2);
		// Otto's root is the root recorded, and holds at most N entries.
		const section = memorySection(otto);
		expect(section).toContain(`Root Topic t0 (${(tree.get("t0") as Node).entries.length} of ${N} entries)`);
		for (const entry of (tree.get("t0") as Node).entries) expect(section).toContain(`- ${entry} (`);
		// Reaching a Fact reads one Topic per level below the root, then the Fact; its link still resolves to the same
		// Fact; and what the path puts before the model stays under the root's bound plus one full Topic per level.
		const topicBound = estimateTextTokens(
			topicReadText(
				{
					id: "t9999999",
					hook: "h".repeat(HOOK_LIMIT),
					parent: "t9999999",
					entries: Array.from({ length: N }, () => ({ id: "t9999999", kind: "topic", hook: "h".repeat(HOOK_LIMIT) })),
				},
				N,
			),
		);
		for (const fact of ["f1", "f2", `f${FACTS / 2}`, `f${FACTS}`]) {
			const path = pathTo(fact);
			// Each read is its own line, and only that line's results count: exactly one read, of the id asked.
			const walked: Array<{ text: string; memory: { read: string; tokens: number } }> = [];
			for (const [i, topic] of path.slice(1, -1).entries()) {
				const read = await otto.use("memory_topic", { id: topic });
				expect(read).toContain(`- ${path[i + 2]} (`);
				const results = reads(otto);
				expect(results.map((result) => result.memory.read)).toEqual([topic]);
				expect(read).toContain((results[0] as { text: string }).text);
				walked.push(...results);
			}
			const read = await otto.use("memory_fact", { id: fact });
			expect(read).toContain(`Text:\n"Fact ${fact.slice(1)}.`);
			const linked = links.get(fact);
			if (linked !== undefined) expect(read).toContain(`- ${linked}: "Fact ${linked.slice(1)}"`);
			const factResults = reads(otto);
			expect(factResults.map((result) => result.memory.read)).toEqual([fact]);
			walked.push(...factResults);
			// The walk read one Topic per level below the root, in order, then the Fact.
			expect(walked.map((result) => result.memory.read)).toEqual(path.slice(1));
			for (const result of walked.slice(0, -1)) {
				expect(result.memory.tokens).toBe(estimateTextTokens(result.text));
				expect(result.memory.tokens).toBeLessThanOrEqual(topicBound);
			}
			const tokens =
				(await otto.otto.memorySectionTokens()) + walked.reduce((sum, result) => sum + result.memory.tokens, 0);
			expect(tokens).toBeLessThanOrEqual(
				rootBound + (path.length - 2) * topicBound + estimateTextTokens((walked.at(-1) as { text: string }).text),
			);
		}
		// Every Fact is still readable by its id, in the Topic recorded, and its link still names the same Fact.
		for (let n = 1; n <= FACTS; n++) {
			const read = await otto.use("memory_fact", { id: `f${n}` });
			expect(read).toContain(`Fact f${n}: "Fact ${n}" (in Topic ${factTopic.get(`f${n}`)};`);
			const linked = links.get(`f${n}`);
			if (linked !== undefined) expect(read).toContain(`- ${linked}: "Fact ${linked.slice(1)}"`);
			otto.requests.splice(0, otto.requests.length - 1);
		}
	}, 120_000);
});

describe("/memory", () => {
	it("reads only `/memory` lines: the root, an id, or an argument it can't read", () => {
		expect(memoryCommand("/memory")).toEqual({ kind: "root" });
		expect(memoryCommand("  /memory  ")).toEqual({ kind: "root" });
		expect(memoryCommand("/memory t0")).toEqual({ kind: "root" });
		expect(memoryCommand("/memory t3")).toEqual({ kind: "show", id: "t3" });
		expect(memoryCommand("/memory  f12 ")).toEqual({ kind: "show", id: "f12" });
		expect(memoryCommand("/memory coffee")).toEqual({ kind: "malformed", argument: "coffee" });
		expect(memoryCommand("/memory f1 f2")).toEqual({ kind: "malformed", argument: "f1 f2" });
		expect(memoryCommand("/memoryf1")).toBeUndefined();
		expect(memoryCommand("what is /memory?")).toBeUndefined();
		expect(memoryCommand("/budget")).toBeUndefined();
	});

	it("shows the root Topic's entries, how many of N, and its tokens; a Topic's entries; a Fact with times and links", async () => {
		let clock = Date.parse("2026-12-21T10:00:00Z");
		const calls = { count: 0 };
		const storage = new MemoryStorage();
		const requests: TranscriptContext[] = [];
		const otto = await Otto.open({
			storage,
			models: echoModels({ toolCalls: direct, requests, calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			memoryTopicSize: 4,
			now: () => clock,
		});
		open.push(otto);
		const use = async (tool: string, args: object) =>
			otto.say({ sayId: toSayId(`u-${Math.random()}`), text: `${tool} ${JSON.stringify(args)}` });
		const command = async (text: string) => {
			const outcome = await otto.say({ sayId: toSayId(`c-${Math.random()}`), text });
			if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
			return outcome.text;
		};
		expect(await command("/memory")).toBe(
			`Otto's Memory, root Topic t0: 0 of 4 entries, ${(await otto.memorySectionTokens()).toLocaleString("en-US")} tokens in each request to the model.\n- nothing remembered yet`,
		);
		await use("memory_new_topic", { parent: "t0", hook: "Work" });
		await use("memory_remember", { topic: "t1", hook: "Otto's repo", text: "Otto lives in geut/otto." });
		clock = Date.parse("2026-12-22T09:30:00Z");
		await use("memory_remember", { topic: "t0", hook: "Old", text: "old" });
		await use("memory_remember", { topic: "t0", hook: "Release", text: "Release from [[f1]]; see [[f2]]." });
		clock = Date.parse("2026-12-23T08:00:00Z");
		await use("memory_update", { fact: "f3", hook: "Releases" });
		await use("memory_forget", { id: "f2" });
		const before = await memoryDocs(storage);
		const modelCalls = calls.count;

		const tokens = (await otto.memorySectionTokens()).toLocaleString("en-US");
		expect(await command("/memory")).toBe(
			[
				`Otto's Memory, root Topic t0: 2 of 4 entries, ${tokens} tokens in each request to the model.`,
				'- t1 (topic): "Work"',
				'- f3 (fact): "Releases"',
			].join("\n"),
		);
		expect(await command("/memory t1")).toMatch(
			/^Topic t1: "Work" \(in Topic t0; 1 of 4 entries, \d+ tokens to read\):\n- f1 \(fact\): "Otto's repo"$/,
		);
		expect(await command("/memory f3")).toMatch(
			new RegExp(
				[
					'^Fact f3: "Releases" \\(in Topic t0; \\d+ tokens to read\\)',
					"Told 2026-12-22T09:30:00.000Z, last updated 2026-12-23T08:00:00.000Z\\.",
					"Release from \\[\\[f1\\]\\]; see \\[\\[f2\\]\\]\\.",
					"Links:",
					'- f1: "Otto\'s repo"',
					"- f2: forgotten$",
				].join("\n"),
			),
		);
		// An unknown, forgotten or malformed id: how to use it.
		for (const [line, why] of [
			["/memory f2", "Fact f2 was forgotten."],
			["/memory f9", "There is no Fact f9."],
			["/memory t7", "There is no Topic t7."],
			["/memory coffee", '"coffee" isn\'t a Topic or Fact id.'],
		]) {
			expect(await command(line as string)).toBe(
				`${why} Usage: /memory shows the root Topic of Otto's Memory; /memory <id> shows a Topic's entries (an id such as t3) or a Fact (an id such as f7). Memory is unchanged.`,
			);
		}
		// A pasted block after /memory: the reply quotes a short preview of it, not the whole block.
		const pasted = `${"x".repeat(5_000)}\n${"y".repeat(5_000)}`;
		const reply = await command(`/memory ${pasted}`);
		expect(reply).toBe(
			`"${"x".repeat(40)}…" isn't a Topic or Fact id. Usage: /memory shows the root Topic of Otto's Memory; /memory <id> shows a Topic's entries (an id such as t3) or a Fact (an id such as f7). Memory is unchanged.`,
		);
		expect(reply.length).toBeLessThan(300);
		expect(await command("/memory short\nsecond line")).toMatch(/^"short…" isn't a Topic or Fact id\./);
		// A zero-padded or overlong numeric id isn't an id: it can't name f1 (live) as forgotten, and isn't echoed whole.
		for (const padded of [`f${"0".repeat(5_000)}1`, "f01", `t${"9".repeat(5_000)}`]) {
			const answer = await command(`/memory ${padded}`);
			expect(answer).toMatch(/isn't a Topic or Fact id\. Usage: \/memory /);
			expect(answer).not.toMatch(/forgotten|There is no/);
			expect(answer.length).toBeLessThan(300);
		}
		expect(memoryCommand("/memory f01")).toEqual({ kind: "malformed", argument: "f01" });
		expect(memoryCommand("/memory f0")).toEqual({ kind: "show", id: "f0" });
		// None of it called the model or changed Memory.
		expect(calls.count).toBe(modelCalls);
		expect(await memoryDocs(storage)).toBe(before);
	});

	it("is answered without the model, arms no wake-up, past the daily budget, and once per say ID", async () => {
		const calls = { count: 0 };
		const wakes: unknown[] = [];
		const otto = await Otto.open({
			storage: new MemoryStorage(),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async (wake) => void wakes.push(wake),
			dailyBudgetTokens: 1,
		});
		open.push(otto);
		await otto.say({ sayId: toSayId("spend"), text: "hello" });
		expect(await otto.mayWorkUnprompted()).toBe(false);
		const modelCalls = calls.count;
		const armed = wakes.length;
		const first = await otto.say({ sayId: toSayId("m1"), text: "/memory" });
		expect(first).toMatchObject({
			kind: "answer",
			text: expect.stringMatching(/^Otto's Memory, root Topic t0: 0 of 12/),
		});
		expect(await otto.say({ sayId: toSayId("m1"), text: "/memory" })).toEqual(first);
		expect(calls.count).toBe(modelCalls);
		expect(wakes.slice(armed)).not.toContainEqual(expect.objectContaining({ active: true }));
	});
});

describe("A Fact told once, recalled days later", () => {
	it("comes back through Memory reads after the model's context was reset and Otto restarted", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-memory-")), "otto.sqlite");
		let clock = Date.parse("2026-12-21T10:00:00Z");
		const requests: TranscriptContext[] = [];
		const openAt = async () => {
			const otto = await Otto.open({
				storage: await openNodeSqliteStorage(file),
				models: echoModels({ toolCalls: memoryToolCalls, requests }),
				model: ECHO_MODEL,
				wakeHost: async () => {},
				now: () => clock,
			});
			open.push(otto);
			return otto;
		};
		const said = async (otto: Otto, text: string) => {
			const outcome = await otto.say({ sayId: toSayId(`s-${Math.random()}`), text });
			if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
			return outcome.text;
		};
		const first = await openAt();
		expect(await said(first, "remember that the owner's coffee: The owner takes it black, no sugar.")).toMatch(
			/memory_remember answered: Remembered Fact f1 under Topic t0/,
		);
		await first.resetContext();
		await first.close();
		open.splice(0);

		clock = Date.parse("2026-12-24T18:00:00Z");
		const again = await openAt();
		requests.length = 0;
		const answer = await said(again, "what do you remember about the owner's coffee?");
		expect(answer).toContain("memory_fact answered:");
		expect(answer).toContain("The owner takes it black, no sugar.");
		expect(answer).toContain("remembered 2026-12-21T10:00:00.000Z");
		// The model's context held no earlier line: the Fact came through the reads, not the transcript.
		const firstRequest = requests[0] as TranscriptContext;
		const transcript = (firstRequest.messages as Message[])
			.filter((message) => message.role !== "system")
			.map((message) => JSON.stringify(message.content));
		expect(transcript.join("\n")).not.toContain("black, no sugar");
		expect(transcript.join("\n")).not.toContain("remember that");
		expect(await said(again, "/memory f1")).toMatch(
			/^Fact f1: "the owner's coffee" .*\nTold 2026-12-21T10:00:00\.000Z, last updated 2026-12-21T10:00:00\.000Z\.\nThe owner takes it black, no sugar\.$/,
		);
		expect(await said(again, "/memory")).toContain(`- f1 (fact): "the owner's coffee"`);
	});
});
