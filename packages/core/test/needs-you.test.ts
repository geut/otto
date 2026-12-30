import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, memoryLinkPair, type Reference } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	type EntryRecord,
	Harness,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
	type Storage,
	type Wake,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, type OttoPrincipal } from "../src/conversation.ts";
import {
	askOwner,
	dismissNeedsYou,
	NEEDS_YOU_ENTRY,
	NEEDS_YOU_RESUME_ENTRY,
	NeedsYou,
	needsYouCommand,
	needsYouExtension,
	needsYouOf,
	readAnswer,
	resumePrompt,
} from "../src/needs-you.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { type JudgmentEvent, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels, type ScriptedToolCall } from "../src/testing.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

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

async function openOtto(options: Partial<OttoOptions> = {}) {
	const errors: unknown[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({ toolCalls: [ASK] }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		...options,
	});
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await otto.close();
	};
	cleanup.push(close);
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
	return { otto, conversation, close };
}

const texts = (conversation: Reference<typeof Conversation>) =>
	conversation.entries.value.map((line) => `${line.who}: ${line.text}`);

const until = <T>(read: () => T, check: (value: T) => boolean) =>
	vi.waitFor(
		() => {
			const value = read();
			if (!check(value)) throw new Error(`not yet: ${JSON.stringify(value)}`);
			return value;
		},
		{ timeout: 5_000, interval: 10 },
	);

const say = async (otto: Otto, sayId: string, text: string) => {
	const outcome = await otto.say({ sayId: toSayId(sayId), text });
	if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
	return outcome.text;
};

const sqliteFile = () => join(mkdtempSync(join(tmpdir(), "otto-needs-")), "otto.sqlite");

/** Every entry of the root Conversation, read by a Harness of its own on the closed Otto's file. */
async function recordedEntries(file: string): Promise<EntryRecord[]> {
	const harness = await Harness.open(
		(await openNodeSqliteStorage(file)) as Storage,
		{ models: echoModels(), registry: createRegistry() },
		context,
	);
	try {
		const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
		if (root === undefined) return [];
		return [...(await root.entries({ order: "ascending" }, 1_000, undefined, context)).items];
	} finally {
		await harness.close(context);
	}
}

const KEY = "geut-otto-11-3e389142";
const judgment = (revision: number): JudgmentEvent => ({
	revision,
	ticket: KEY,
	kind: "question",
	identity: revision.toString(16).padStart(64, "0"),
	data: {
		ticket: {
			key: KEY,
			displayRef: "geut/otto#11",
			title: "Needs you",
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 0, total: 3, current: null },
			updatedAt: "2026-12-21T09:30:00.000Z",
		},
		attention: [{ kind: "agent_question", status: "open", question: "Which storage?" }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
	readAt: Date.now(),
});

const carryingOn = (id: string, answer: string) => `otto: Carrying on with Needs you ${id}: ${answer}`;

describe("a Needs you", () => {
	it("is put in the Conversation with the decision, options and reasoning, and the run ends without waiting", async () => {
		const file = sqliteFile();
		const { otto, close } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		const answer = await say(otto, "s1", "unsure PR 7");
		expect(answer).toMatch(/^ask_owner answered: Asked the owner: Needs you [0-9a-f]{8} /);
		const [item] = await otto.needsYou();
		expect(item).toMatchObject({
			decision: "What to do about PR 7?",
			options: ["Merge PR 7", "Wait on PR 7"],
			reasoning: "I lean to waiting on PR 7: its tests are flaky.",
		});
		// Waiting holds no process and no alarm.
		expect(otto.wake()).toEqual({ active: false });
		await close();
		const entries = await recordedEntries(file);
		const shown = entries.flatMap((entry) => {
			const data = needsYouOf(entry);
			return data === undefined ? [] : [data];
		});
		expect(shown).toEqual([
			{ id: item?.id, decision: item?.decision, options: item?.options, reasoning: item?.reasoning },
		]);
		// Written, not said to the model: it starts no run.
		expect(entries.find((entry) => entry.kind === NEEDS_YOU_ENTRY)?.model).toBeUndefined();
	});

	it("leaves the Conversation free: a new line is answered and a judgment event runs while it is open", async () => {
		const { otto, conversation } = await openOtto();
		await say(otto, "s1", "unsure PR 7");
		expect(await say(otto, "s2", "hello")).toBe('heard "hello" (line 2)');
		await otto.judge(judgment(1));
		await until(
			() => texts(conversation),
			(lines) =>
				lines.at(-1) ===
				'otto: [Ticket geut/otto#11 an agent asks a question: "Which storage?".]\nSuggestion: look into geut/otto#11 (question) and answer it.\nNext step: answer the agent\'s question in the factory.',
		);
		expect(await otto.needsYou()).toHaveLength(1);
	});

	it("resumes the work with the option the owner picks by number", async () => {
		const file = sqliteFile();
		const { otto, conversation, close } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		await say(otto, "s1", "unsure PR 7");
		const [item] = await otto.needsYou();
		const id = item?.id ?? "";
		expect(await otto.answer(id, "2")).toMatchObject({
			result: "answered",
			answer: { option: 2, text: "Wait on PR 7" },
		});
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
		expect(await otto.needsYou()).toEqual([]);
		await close();
		// The resume's input carries the decision, the options, the reasoning and the answer.
		const resume = (await recordedEntries(file)).find((entry) => entry.kind === NEEDS_YOU_RESUME_ENTRY);
		const told = resume?.model?.[0];
		const content = told?.role === "user" ? told.content : undefined;
		expect(content).toBe(
			resumePrompt({
				id,
				decision: "What to do about PR 7?",
				options: ["Merge PR 7", "Wait on PR 7"],
				reasoning: "I lean to waiting on PR 7: its tests are flaky.",
				answer: { option: 2, text: "Wait on PR 7" },
			}),
		);
		expect(content).toContain('Decision: "What to do about PR 7?"');
		expect(content).toContain('1. "Merge PR 7"');
		expect(content).toContain('Otto\'s reasoning then: "I lean to waiting on PR 7: its tests are flaky."');
	});

	it("resumes the work with the owner's own words", async () => {
		const { otto, conversation } = await openOtto();
		await say(otto, "s1", "unsure PR 7");
		const id = (await otto.needsYou())[0]?.id ?? "";
		expect(await otto.answer(id, "  Ask Ana first  ")).toMatchObject({
			result: "answered",
			answer: { text: "Ask Ana first" },
		});
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, '"Ask Ana first"'),
		);
	});

	it("is answered after Otto is closed and opened again on the same storage", async () => {
		const file = sqliteFile();
		const first = await openOtto({ storage: await openNodeSqliteStorage(file) });
		await say(first.otto, "s1", "unsure PR 7");
		const id = (await first.otto.needsYou())[0]?.id ?? "";
		await first.close();

		const { otto, conversation } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		expect((await otto.needsYou()).map((item) => item.id)).toEqual([id]);
		expect(otto.wake()).toEqual({ active: false });
		expect(await otto.answer(id, "1")).toMatchObject({ result: "answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
	});

	it("keeps several open at once, oldest first, each answered and resumed on its own", async () => {
		const { otto, conversation } = await openOtto();
		await say(otto, "s1", "unsure PR 7");
		await say(otto, "s2", "unsure PR 8");
		const open = await otto.needsYou();
		expect(open.map((item) => item.decision)).toEqual(["What to do about PR 7?", "What to do about PR 8?"]);
		const [seven, eight] = open.map((item) => item.id);
		await otto.answer(eight ?? "", "1");
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(eight ?? "", 'option 1, "Merge PR 8"'),
		);
		expect((await otto.needsYou()).map((item) => item.id)).toEqual([seven]);
		await otto.answer(seven ?? "", "2");
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(seven ?? "", 'option 2, "Wait on PR 7"'),
		);
		expect(await otto.needsYou()).toEqual([]);
	});

	it("resumes once when answered twice, and reports unknown IDs and options out of range", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await openOtto({ models: echoModels({ toolCalls: [ASK], calls }) });
		await say(otto, "s1", "unsure PR 7");
		const id = (await otto.needsYou())[0]?.id ?? "";
		expect(await otto.answer("nope", "1")).toEqual({ result: "not_found" });
		expect(await otto.answer(id, "3")).toMatchObject({ result: "invalid" });
		expect(await otto.answer(id, "0")).toMatchObject({ result: "invalid" });
		expect(await otto.answer(id, "-1")).toMatchObject({ result: "invalid" });
		expect(await otto.answer(id, "   ")).toMatchObject({ result: "invalid" });
		// Still open after the invalid answers.
		expect(await otto.needsYou()).toHaveLength(1);
		expect(await otto.answer(id, "1")).toMatchObject({ result: "answered" });
		expect(await otto.answer(id, "2")).toMatchObject({ result: "already_answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
		const before = calls.count;
		expect(await otto.answer(id, "Something else")).toMatchObject({ result: "already_answered" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(before);
		expect(texts(conversation).filter((line) => line.startsWith("otto: Carrying on"))).toHaveLength(1);
	});

	it("leaves the host's wake-up alone for an answer that starts nothing", async () => {
		const wakes: Wake[] = [];
		const { otto, conversation } = await openOtto({ wakeHost: async (wake) => void wakes.push(wake) });
		await say(otto, "s1", "unsure PR 7");
		const id = (await otto.needsYou())[0]?.id ?? "";
		expect(otto.wake()).toEqual({ active: false });
		wakes.length = 0;
		for (const [to, answer] of [
			["nope", "1"],
			[id, "3"],
			[id, "-1"],
			[id, " "],
		] as const) {
			expect((await otto.answer(to, answer)).result).toMatch(/^(not_found|invalid)$/);
		}
		expect(wakes).toEqual([]);
		// A good answer arms the host first.
		expect(await otto.answer(id, "1")).toMatchObject({ result: "answered" });
		expect(wakes[0]?.active).toBe(true);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		wakes.length = 0;
		expect(await otto.answer(id, "2")).toMatchObject({ result: "already_answered" });
		expect(wakes).toEqual([]);
	});

	it("never sets back the host's wake-up that another answer armed and hasn't committed yet", async () => {
		const wakes: Wake[] = [];
		// Active wake-ups wait on these, in turn, once recorded: the test holds a caller between its arming and its commit.
		const holds: Array<Promise<void>> = [];
		const wakeHost = async (wake: Wake) => {
			wakes.push(wake);
			if (wake.active) await holds.shift();
		};
		const { otto, conversation } = await openOtto({ wakeHost });
		await say(otto, "s1", "unsure PR 7");
		await say(otto, "s2", "unsure PR 8");
		const [seven, eight] = (await otto.needsYou()).map((item) => item.id ?? "");
		const held = () => {
			let release = () => {};
			holds.push(new Promise<void>((resolve) => (release = resolve)));
			return () => release();
		};
		const armed = (count: number) => vi.waitFor(() => expect(wakes.filter((wake) => wake.active)).toHaveLength(count));
		wakes.length = 0;
		// A duplicate passes its check before the winning answer commits, and waits there.
		const releaseDuplicate = held();
		const duplicate = otto.answer(seven ?? "", "2");
		await armed(1);
		expect(await otto.answer(seven ?? "", "1")).toMatchObject({ result: "answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(seven ?? "", 'option 1, "Merge PR 7"'),
		);
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		// The answer to PR 8 arms the host and waits before its signal is committed.
		const releaseEight = held();
		const answering = otto.answer(eight ?? "", "2");
		const before = wakes.filter((wake) => wake.active).length;
		await armed(before + 1);
		const armedAt = wakes.length;
		// The duplicate ends with nothing started: it must not set the host's wake-up back while PR 8 is in flight.
		releaseDuplicate();
		expect(await duplicate).toMatchObject({ result: "already_answered" });
		expect(wakes.slice(armedAt)).toEqual([]);
		releaseEight();
		expect(await answering).toMatchObject({ result: "answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(eight ?? "", 'option 2, "Wait on PR 8"'),
		);
	});

	it("keeps the host armed when a run goes idle while an answer waits before its signal", async () => {
		const wakes: Wake[] = [];
		// Once set, the next active wake-up the host gets waits here: the answer's own arming, held before its signal.
		let gate: Promise<void> | undefined;
		const wakeHost = async (wake: Wake) => {
			wakes.push(wake);
			if (wake.active && gate !== undefined) {
				const held = gate;
				gate = undefined;
				await held;
			}
		};
		const { otto, conversation } = await openOtto({
			models: echoModels({ toolCalls: [ASK], slowMs: 300 }),
			wakeHost,
		});
		await say(otto, "s1", "unsure PR 7");
		const id = (await otto.needsYou())[0]?.id ?? "";
		// A run is going.
		const running = say(otto, "s2", "slow hello");
		await until(
			() => conversation.answering.value,
			(answering) => answering,
		);
		let release = () => {};
		gate = new Promise<void>((resolve) => (release = resolve));
		const answering = otto.answer(id, "1");
		await vi.waitFor(() => expect(gate).toBeUndefined());
		const armedAt = wakes.length;
		// The run ends and the Harness goes idle, while the answer waits before its signal is committed.
		expect(await running).toBe('heard "slow hello" (line 2)');
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(wakes.slice(armedAt).filter((wake) => !wake.active)).toEqual([]);
		release();
		expect(await answering).toMatchObject({ result: "answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
		// Once nothing is in flight and the resume is done, the host is told the Harness is idle.
		await vi.waitFor(() => expect(wakes.at(-1)).toEqual({ active: false }));
	});

	it("resumes even past today's budget", async () => {
		const { otto, conversation } = await openOtto({ dailyBudgetTokens: 1 });
		await say(otto, "s1", "unsure PR 7");
		expect(await otto.mayWorkUnprompted()).toBe(false);
		const id = (await otto.needsYou())[0]?.id ?? "";
		expect(await otto.answer(id, "2")).toMatchObject({ result: "answered" });
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
	});
});

describe("a Needs you's answer", () => {
	it("is an option's number, or the owner's own words", () => {
		const options = ["Merge", "Wait"];
		expect(readAnswer("1", options)).toEqual({ option: 1, text: "Merge" });
		expect(readAnswer(" 2 ", options)).toEqual({ option: 2, text: "Wait" });
		expect(readAnswer("3", options)).toBeUndefined();
		expect(readAnswer("0", options)).toBeUndefined();
		expect(readAnswer("-1", options)).toBeUndefined();
		expect(readAnswer("+2", options)).toEqual({ option: 2, text: "Wait" });
		expect(readAnswer("", options)).toBeUndefined();
		expect(readAnswer("merge it, 2 reviewers agree", options)).toEqual({ text: "merge it, 2 reviewers agree" });
	});
});

describe("the owner's /needs and /answer", () => {
	const ID = /Needs you ([0-9a-f]{8}) /;
	const idOf = (reply: string) => ID.exec(reply)?.[1] ?? "";

	it("lists the open items with their IDs, decisions and numbered options, without the model", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await openOtto({ models: echoModels({ toolCalls: [ASK], calls }) });
		expect(await say(otto, "n0", "/needs")).toBe("No Needs you is open.");
		const seven = idOf(await say(otto, "s1", "unsure PR 7"));
		const eight = idOf(await say(otto, "s2", "unsure PR 8"));
		const before = calls.count;
		expect(await say(otto, "n1", "/needs")).toBe(
			[
				"2 Needs you items are open:",
				`${seven}: "What to do about PR 7?"`,
				'  1. "Merge PR 7"',
				'  2. "Wait on PR 7"',
				`${eight}: "What to do about PR 8?"`,
				'  1. "Merge PR 8"',
				'  2. "Wait on PR 8"',
				"Answer one with /answer <id> <option number or your own words>.",
			].join("\n"),
		);
		expect(calls.count).toBe(before);
		// The line and Otto's reply show in the Conversation.
		await until(
			() => texts(conversation),
			(lines) =>
				lines.at(-2) === "owner: /needs" && (lines.at(-1) ?? "").startsWith("otto: 2 Needs you items are open:"),
		);
		expect(await say(otto, "n2", "/needs please")).toMatch(/^Usage: \/needs lists/);
	});

	it("answers one by option number through `say`, and Otto carries on with it", async () => {
		const { otto, conversation } = await openOtto();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		expect(await say(otto, "a1", `/answer ${id} 2`)).toBe(
			`Answered Needs you ${id} with option 2, "Wait on PR 7". Otto carries on with it.`,
		);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
		expect(texts(conversation).slice(-3)).toEqual([
			`owner: /answer ${id} 2`,
			`otto: Answered Needs you ${id} with option 2, "Wait on PR 7". Otto carries on with it.`,
			carryingOn(id, 'option 2, "Wait on PR 7"'),
		]);
		expect(await say(otto, "n1", "/needs")).toBe("No Needs you is open.");
	});

	it("answers one in the owner's own words over Chord", async () => {
		const { otto, conversation } = await openOtto();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await conversation.say({ text: `/answer ${id}   ask Ana, she knows` }, context);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, '"ask Ana, she knows"'),
		);
		expect(texts(conversation)).toContain(
			`otto: Answered Needs you ${id} in your own words, "ask Ana, she knows". Otto carries on with it.`,
		);
	});

	it("says what was recorded for a repeated, unknown, out of range or malformed answer", async () => {
		const { otto } = await openOtto();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		expect(await say(otto, "a0", "/answer nope 1")).toBe('No Needs you "nope". /needs lists the open ones.');
		expect(await say(otto, "a1", `/answer ${id} 3`)).toBe(
			`Usage: /answer <id> <option number or your own words>. Needs you ${id} has options 1 to 2; it is still open.`,
		);
		expect(await say(otto, "a2", `/answer ${id}`)).toMatch(/^Usage: \/answer <id> /);
		expect(await say(otto, "a3", "/answer")).toMatch(/^Usage: \/answer <id> /);
		expect(await say(otto, "a4", `/answer ${id} 1`)).toMatch(/^Answered Needs you /);
		expect(await say(otto, "a5", `/answer ${id} 2`)).toBe(
			`Needs you ${id} was already answered: this answer changes nothing.`,
		);
	});

	it("gives the same reply to the same say again and resumes the work once", async () => {
		const calls = { count: 0 };
		const { otto, conversation } = await openOtto({ models: echoModels({ toolCalls: [ASK], calls }) });
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		const reply = await say(otto, "a1", `/answer ${id} 1`);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
		const before = calls.count;
		expect(await say(otto, "a1", `/answer ${id} 1`)).toBe(reply);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(calls.count).toBe(before);
		expect(texts(conversation).filter((line) => line.startsWith("otto: Carrying on"))).toHaveLength(1);
		expect(texts(conversation).filter((line) => line === `owner: /answer ${id} 1`)).toHaveLength(1);
	});

	it("arms the host before the answer wakes the waiter, and leaves it alone for /needs", async () => {
		const wakes: Wake[] = [];
		const { otto, conversation } = await openOtto({ wakeHost: async (wake) => void wakes.push(wake) });
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		wakes.length = 0;
		await say(otto, "n1", "/needs");
		await say(otto, "a0", `/answer ${id} 9`);
		expect(wakes).toEqual([]);
		await say(otto, "a1", `/answer ${id} 1`);
		expect(wakes[0]?.active).toBe(true);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 1, "Merge PR 7"'),
		);
	});

	it("lists and answers after Otto is closed and opened again", async () => {
		const file = sqliteFile();
		const first = await openOtto({ storage: await openNodeSqliteStorage(file) });
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		await first.close();

		const { otto, conversation } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		expect(await say(otto, "n1", "/needs")).toContain(`${id}: "What to do about PR 7?"`);
		await say(otto, "a1", `/answer ${id} 2`);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
	});

	it("keeps the host armed when the process stops between storing the answer and delivering it", async () => {
		const file = sqliteFile();
		const wakes: Wake[] = [];
		let armings = 0;
		let failAt = Number.POSITIVE_INFINITY;
		const first = await openOtto({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				wakes.push(wake);
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		// The arming before the reply's commit goes through; the one before the delivery stops the process.
		failAt = armings + 2;
		wakes.length = 0;
		await expect(first.otto.say({ sayId: toSayId("a1"), text: `/answer ${id} 2` })).rejects.toThrow(/stops here/);
		// Armed before the answer was stored, and never set back: the host's wake-up brings the object back.
		expect(wakes[0]?.active).toBe(true);
		expect(wakes.at(-1)?.active).toBe(true);
		expect(await first.otto.needsYou()).toEqual([]);
		await first.close();

		// The host's wake-up fires on a new process: it delivers the answer, without the say coming again.
		const { otto, conversation } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		await otto.resume();
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
		// The bridge sends the say again: the same reply, and no second resume.
		expect(await say(otto, "a1", `/answer ${id} 2`)).toMatch(/^Answered Needs you /);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(texts(conversation).filter((line) => line.startsWith("otto: Carrying on"))).toHaveLength(1);
	});

	it("gives a Chord answer sent again after a restart its first outcome, delivering once what was stored", async () => {
		const file = sqliteFile();
		let armings = 0;
		let failAt = Number.POSITIVE_INFINITY;
		const first = await openOtto({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		// Stopped after the answer is stored, before it is delivered: the client never hears the outcome.
		failAt = armings + 2;
		const request = { needsYou: id, answer: "2", requestId: "tap-1" };
		await expect(first.conversation.answerNeedsYou(request, context)).rejects.toThrow();
		await first.close();

		const { conversation } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		const outcome = { result: "answered", option: 2, text: "Wait on PR 7" };
		expect(await conversation.answerNeedsYou(request, context)).toEqual(outcome);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
		expect(await conversation.answerNeedsYou(request, context)).toEqual(outcome);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(texts(conversation).filter((line) => line.startsWith("otto: Carrying on"))).toHaveLength(1);
		expect(texts(conversation).filter((line) => line === `owner: /answer ${id} 2`)).toHaveLength(1);
	});

	it("leaves another item's pending answer alone when a Chord answer changes nothing, until its own retry", async () => {
		const wakes: Wake[] = [];
		let armings = 0;
		let failFrom = Number.POSITIVE_INFINITY;
		const { otto, conversation } = await openOtto({
			wakeHost: async (wake) => {
				wakes.push(wake);
				if (wake.active && ++armings >= failFrom) throw new Error("the host can't be armed");
			},
		});
		const seven = idOf(await say(otto, "s1", "unsure PR 7"));
		const eight = idOf(await say(otto, "s2", "unsure PR 8"));
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		const answer = (needsYou: string, answer: string, requestId: string) =>
			conversation.answerNeedsYou({ needsYou, answer, requestId }, context);
		const carriedOn = () => texts(conversation).filter((line) => line.startsWith("otto: Carrying on"));
		// The answer to PR 7 is stored, and arming the host to deliver it fails, now and after.
		failFrom = armings + 2;
		await expect(answer(seven, "2", "tap-1")).rejects.toThrow();
		wakes.length = 0;

		expect(await answer("nope", "1", "tap-2")).toEqual({ result: "not_found" });
		expect(await answer(eight, "9", "tap-3")).toEqual({ result: "invalid" });
		expect(await answer(seven, "1", "tap-4")).toEqual({ result: "already_answered" });
		expect(wakes).toEqual([]);

		// A request known as invalid, sent again with an answer that would be taken: still invalid, and the host stays
		// armed for the pending answer.
		failFrom = Number.POSITIVE_INFINITY;
		expect(await answer(eight, "1", "tap-3")).toEqual({ result: "invalid" });
		expect(wakes.at(-1)?.active).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(carriedOn()).toEqual([]);

		expect(await answer(seven, "2", "tap-1")).toEqual({ result: "answered", option: 2, text: "Wait on PR 7" });
		await until(carriedOn, (lines) => lines.length > 0);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(carriedOn()).toEqual([carryingOn(seven, 'option 2, "Wait on PR 7"')]);
		expect((await otto.needsYou()).map((item) => item.id)).toEqual([eight]);
	});

	it("arms the host for a Chord answer that is taken, and leaves it alone for one that changes nothing", async () => {
		const wakes: Wake[] = [];
		const { otto, conversation } = await openOtto({ wakeHost: async (wake) => void wakes.push(wake) });
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		wakes.length = 0;
		const answer = (needsYou: string, answer: string) =>
			conversation.answerNeedsYou({ needsYou, answer, requestId: crypto.randomUUID() }, context);
		await answer(id, "9");
		await answer("nope", "1");
		expect(wakes).toEqual([]);
		await answer(id, "1");
		expect(wakes[0]?.active).toBe(true);
	});

	it("posts the budget notice when the resumed work crosses today's budget", async () => {
		const { otto, conversation } = await openOtto();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		const spent = Number(/has spent ([\d,]+) tokens?/.exec(await say(otto, "b1", "/budget"))?.[1]?.replaceAll(",", ""));
		await say(otto, "b2", `/budget ${spent + 1}`);
		expect(await otto.mayWorkUnprompted()).toBe(true);
		await say(otto, "a1", `/answer ${id} 1`);
		await until(
			() => texts(conversation),
			(lines) => lines.some((line) => line.startsWith("otto: Otto reached today's budget")),
		);
		expect(await otto.mayWorkUnprompted()).toBe(false);
	});

	it("keeps the host armed while a reopened Otto delivers a stored answer", async () => {
		const file = sqliteFile();
		let failAt = Number.POSITIVE_INFINITY;
		let armings = 0;
		const first = await openOtto({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		failAt = armings + 2;
		await expect(first.otto.say({ sayId: toSayId("a1"), text: `/answer ${id} 2` })).rejects.toThrow(/stops here/);
		await first.close();

		// Each wake-up the host gets on reopening, with how many times the model had started by then.
		const calls = { count: 0 };
		const wakes: Array<{ wake: Wake; calls: number }> = [];
		const { conversation } = await openOtto({
			storage: await openNodeSqliteStorage(file),
			models: echoModels({ toolCalls: [ASK], calls }),
			wakeHost: async (wake) => void wakes.push({ wake, calls: calls.count }),
		});
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === carryingOn(id, 'option 2, "Wait on PR 7"'),
		);
		await vi.waitFor(() => expect(wakes.at(-1)?.wake).toEqual({ active: false }));
		// Never idle before the resumed run started: a recovery wake-up is never replaced while Otto starts.
		expect(wakes.filter(({ wake, calls }) => !wake.active && calls === 0)).toEqual([]);
	});

	it("checks the budget after a resumed run whose answer a stopped process delivered", async () => {
		const file = sqliteFile();
		const first = await openOtto({ storage: await openNodeSqliteStorage(file) });
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		const spent = Number(
			/has spent ([\d,]+) tokens?/.exec(await say(first.otto, "b1", "/budget"))?.[1]?.replaceAll(",", ""),
		);
		await say(first.otto, "b2", `/budget ${spent + 1}`);
		// Delivered, and the process stops before the resumed run is answered.
		await say(first.otto, "a1", `/answer ${id} 1`);
		await first.close();

		const { otto, conversation } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		await until(
			() => texts(conversation),
			(lines) => lines.some((line) => line.startsWith("otto: Otto reached today's budget")),
		);
		expect(texts(conversation)).toContain(carryingOn(id, 'option 1, "Merge PR 7"'));
		expect(await otto.mayWorkUnprompted()).toBe(false);
	});
});

describe("a plain reply in the Conversation", () => {
	/** "decide <topic>" makes the model ask a yes or no question. */
	const YES_NO: ScriptedToolCall = {
		line: /^decide /,
		tool: "ask_owner",
		args: (line) => ({
			decision: `Do ${line.slice("decide ".length)}?`,
			options: ["Yes", "No"],
			reasoning: "I can't tell.",
		}),
	};
	const setup = async (options: Partial<OttoOptions> = {}, toolCalls = [ASK, YES_NO]) => {
		const calls = { count: 0 };
		const held = await openOtto({ models: echoModels({ toolCalls, calls }), ...options });
		const carriedOn = () => texts(held.conversation).filter((line) => line.startsWith("otto: Carrying on"));
		return { ...held, calls, carriedOn };
	};
	const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

	it("answers the one open Needs you as `/answer` does, without the model, and once for the same say", async () => {
		const { otto, conversation, calls, carriedOn } = await setup();
		await say(otto, "s1", "decide A");
		const id = (await otto.needsYou())[0]?.id ?? "";
		const reply = await say(otto, "r1", "Yes, go ahead!");
		expect(reply).toBe(`Answered Needs you ${id} with option 1, "Yes". Otto carries on with it.`);
		await until(carriedOn, (lines) => lines.length > 0);
		expect(texts(conversation).slice(-3)).toEqual([
			"owner: Yes, go ahead!",
			`otto: ${reply}`,
			carryingOn(id, 'option 1, "Yes"'),
		]);
		// Sent again, also with another Needs you open by then: the first reply, and nothing is answered.
		await say(otto, "s2", "decide B");
		const before = calls.count;
		expect(await say(otto, "r1", "Yes, go ahead!")).toBe(reply);
		await settle();
		expect(calls.count).toBe(before);
		expect(carriedOn()).toHaveLength(1);
		expect(await otto.needsYou()).toMatchObject([{ decision: "Do B?" }]);
	});

	it("keeps a line the model got with the model when its say comes again with a Needs you open", async () => {
		const { otto } = await setup();
		expect(await say(otto, "r1", "yes")).toBe('heard "yes" (line 1)');
		await say(otto, "s1", "decide A");
		expect(await say(otto, "r1", "yes")).toBe('heard "yes" (line 1)');
		expect(await otto.needsYou()).toHaveLength(1);
	});

	it("is taken over Chord too", async () => {
		const { otto, conversation, carriedOn } = await setup();
		await say(otto, "s1", "unsure PR 7");
		const id = (await otto.needsYou())[0]?.id ?? "";
		await conversation.say({ text: "wait on PR 7", waitForAnswer: true }, context);
		await until(carriedOn, (lines) => lines.length > 0);
		expect(carriedOn()).toEqual([carryingOn(id, 'option 2, "Wait on PR 7"')]);
	});

	it("asks which one it means with two open, without the model, and answers the one named next", async () => {
		const { otto, conversation, calls, carriedOn } = await setup();
		await say(otto, "s1", "decide A");
		await say(otto, "s2", "decide B");
		const [a = "", b = ""] = (await otto.needsYou()).map((item) => item.id);
		const before = calls.count;
		const which = await say(otto, "r1", "go ahead");
		expect(which).toBe(
			[
				"Which one do you mean? Nothing was answered.",
				"2 Needs you items are open:",
				`${a}: "Do A?"`,
				'  1. "Yes"',
				'  2. "No"',
				`${b}: "Do B?"`,
				'  1. "Yes"',
				'  2. "No"',
				"Answer one with /answer <id> <option number or your own words>.",
				`Or name it in your reply, such as "${a} 1".`,
			].join("\n"),
		);
		await settle();
		expect(calls.count).toBe(before);
		expect(await otto.needsYou()).toHaveLength(2);
		await until(
			() => texts(conversation),
			(lines) => lines.at(-1) === `otto: ${which}`,
		);
		expect(await say(otto, "r2", `go ahead with ${b}`)).toContain(`Answered Needs you ${b} with option 1`);
		await until(carriedOn, (lines) => lines.length > 0);
		expect((await otto.needsYou()).map((item) => item.id)).toEqual([a]);
		// The first reply again, though one is open now.
		expect(await say(otto, "r1", "go ahead")).toBe(which);
		expect(await otto.needsYou()).toHaveLength(1);
	});

	it.each(["what's the status of ticket 7?", "sounds risky", "go ahead"])(
		"leaves %j to the model when it answers nothing",
		async (line) => {
			const { otto } = await setup();
			await say(otto, "s1", "unsure PR 7");
			expect(await say(otto, "r1", line)).toBe(`heard ${JSON.stringify(line)} (line 2)`);
			expect(await otto.needsYou()).toHaveLength(1);
		},
	);

	it("delivers an answer stored before the process stopped when the say comes again", async () => {
		const file = sqliteFile();
		let armings = 0;
		let failAt = Number.POSITIVE_INFINITY;
		const first = await setup({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		await say(first.otto, "s1", "decide A");
		const id = (await first.otto.needsYou())[0]?.id ?? "";
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		failAt = armings + 2;
		await expect(first.otto.say({ sayId: toSayId("r1"), text: "no" })).rejects.toThrow(/stops here/);
		await first.close();

		const { otto, carriedOn } = await setup({ storage: await openNodeSqliteStorage(file) });
		expect(await say(otto, "r1", "no")).toContain(`Answered Needs you ${id} with option 2`);
		await until(carriedOn, (lines) => lines.length > 0);
		await say(otto, "r1", "no");
		await settle();
		expect(carriedOn()).toEqual([carryingOn(id, 'option 2, "No"')]);
	});

	it("raises no second Needs you for a decision still open, and one for other options", async () => {
		const other: ScriptedToolCall = {
			line: /^other options$/,
			tool: "ask_owner",
			args: { decision: "Do A?", options: ["Yes", "Later"], reasoning: "Hm." },
		};
		const { otto, conversation } = await setup({}, [YES_NO, other]);
		await say(otto, "s1", "decide A");
		const id = (await otto.needsYou())[0]?.id ?? "";
		expect(await say(otto, "s2", "decide A")).toContain(
			`You already asked the owner this: Needs you ${id} is still open`,
		);
		expect(await otto.needsYou()).toHaveLength(1);
		expect(texts(conversation).filter((line) => line.startsWith("otto: [Needs you "))).toHaveLength(1);
		await say(otto, "s3", "other options");
		expect(await otto.needsYou()).toHaveLength(2);
	});

	it("doesn't ask a decision again once it is answered, in the work that resumed or later", async () => {
		const again: ScriptedToolCall = {
			line: /^The owner answered Needs you/,
			tool: "ask_owner",
			args: { decision: "Do A?", options: ["Yes", "No"], reasoning: "Still unsure." },
		};
		const { otto, conversation } = await setup({}, [YES_NO, again]);
		await say(otto, "s1", "decide A");
		const id = (await otto.needsYou())[0]?.id ?? "";
		await say(otto, "r1", "no");
		await until(
			() => texts(conversation).at(-1),
			(line) => line?.includes(`The owner already answered this, as Needs you ${id}: option 2, "No".`) === true,
		);
		expect(await otto.needsYou()).toEqual([]);
		expect(await say(otto, "s2", "decide A")).toContain(`The owner already answered this, as Needs you ${id}`);
		expect(await otto.needsYou()).toEqual([]);
	});

	it.each([
		["go ahead", "Which one do you mean?", 2],
		["go ahead with <A>", "Answered Needs you <A> with option 1", 1],
	])("goes by what is open when it is recorded: %j, with another opened meanwhile", async (line, reply, open) => {
		let meanwhile: (() => Promise<unknown>) | undefined;
		const { otto, carriedOn } = await setup({
			wakeHost: async (wake) => {
				const run = meanwhile;
				if (!wake.active || run === undefined) return;
				meanwhile = undefined;
				await run();
			},
		});
		await say(otto, "s1", "decide A");
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		const id = (await otto.needsYou())[0]?.id ?? "";
		// Between the read that finds A alone and the commit that records the answer, B opens.
		meanwhile = () => say(otto, "s2", "decide B");
		const said = await say(otto, "r1", line.replace("<A>", id));
		expect(meanwhile).toBeUndefined();
		expect(said).toContain(reply.replace("<A>", id));
		expect(await otto.needsYou()).toHaveLength(open);
		if (open === 1) await until(carriedOn, (lines) => lines.length > 0);
		await settle();
		expect(carriedOn()).toHaveLength(2 - open);
		expect(await say(otto, "r1", line.replace("<A>", id))).toBe(said);
	});

	it("gives a say sent again its reply, and leaves another item's pending answer to its own", async () => {
		let armings = 0;
		let failFrom = Number.POSITIVE_INFINITY;
		const { otto, carriedOn } = await setup({
			wakeHost: async (wake) => {
				if (wake.active && ++armings >= failFrom) throw new Error("the host can't be armed");
			},
		});
		await say(otto, "s1", "decide A");
		const a = (await otto.needsYou())[0]?.id ?? "";
		const plain = await say(otto, "r1", "yes");
		await until(carriedOn, (lines) => lines.length === 1);
		await say(otto, "s2", "decide B");
		const command = `/answer ${(await otto.needsYou())[0]?.id} 2`;
		const typed = await say(otto, "r2", command);
		await until(carriedOn, (lines) => lines.length === 2);
		await say(otto, "s3", "decide C");
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		// The answer to C is stored, and arming the host to deliver it fails, now and after.
		failFrom = armings + 2;
		await expect(otto.say({ sayId: toSayId("r3"), text: "no" })).rejects.toThrow(/can't be armed/);
		expect(await say(otto, "r1", "yes")).toBe(plain);
		expect(plain).toContain(a);
		expect(await say(otto, "r2", command)).toBe(typed);
		failFrom = Number.POSITIVE_INFINITY;
		expect(await say(otto, "r1", "yes")).toBe(plain);
		await settle();
		expect(carriedOn()).toHaveLength(2);
		// Its own say delivers it.
		expect(await say(otto, "r3", "no")).toContain('with option 2, "No"');
		await until(carriedOn, (lines) => lines.length === 3);
	});

	/** A setup whose next arming of the host waits for what `between` is given: what happens while a say is under way. */
	const interleaved = async () => {
		let meanwhile: (() => Promise<unknown>) | undefined;
		let armed = true;
		const held = await setup({
			wakeHost: async (wake) => {
				if (!wake.active) return;
				const run = meanwhile;
				meanwhile = undefined;
				await run?.();
				if (run === undefined && !armed) throw new Error("the host can't be armed");
			},
		});
		return {
			...held,
			between: (run: () => Promise<unknown>) => {
				meanwhile = run;
			},
			/** The next arming goes through, and those after it fail; or all go through again. */
			failAfterNext: () => {
				meanwhile = async () => {
					armed = false;
				};
			},
			rearm: () => {
				armed = true;
			},
		};
	};

	it("gives a say overlapping its own copy the stored reply, and leaves another item's pending answer alone", async () => {
		const { otto, carriedOn, between, failAfterNext, rearm } = await interleaved();
		await say(otto, "s1", "decide A");
		let first = "";
		between(async () => {
			first = await say(otto, "r1", "yes");
			await until(carriedOn, (lines) => lines.length === 1);
			await say(otto, "s2", "decide B");
			// The answer to B is stored, and arming the host to deliver it fails, now and after.
			failAfterNext();
			await expect(otto.say({ sayId: toSayId("r2"), text: "no" })).rejects.toThrow(/can't be armed/);
		});
		const second = await say(otto, "r1", "yes");
		expect(first).toContain('with option 1, "Yes"');
		expect(second).toBe(first);
		rearm();
		await settle();
		expect(carriedOn()).toHaveLength(1);
		expect(await say(otto, "r2", "no")).toContain('with option 2, "No"');
		await until(carriedOn, (lines) => lines.length === 2);
	});

	it("gives a say on its way to the model the reply its own copy was answered with meanwhile", async () => {
		const { otto, conversation, calls, carriedOn, between } = await interleaved();
		let first = "";
		let before = 0;
		// Nothing is open when the line is read; then A opens, and the line sent again answers it.
		between(async () => {
			await say(otto, "s1", "decide A");
			first = await say(otto, "r1", "yes");
			await until(carriedOn, (lines) => lines.length === 1);
			before = calls.count;
		});
		expect(await say(otto, "r1", "yes")).toBe(first);
		expect(first).toContain('with option 1, "Yes"');
		await settle();
		expect(calls.count).toBe(before);
		expect(carriedOn()).toHaveLength(1);
		expect(texts(conversation).filter((line) => line === "owner: yes")).toHaveLength(1);
	});

	it("gives a say about to answer the model's reply its own copy got meanwhile", async () => {
		const { otto, conversation, carriedOn, between } = await interleaved();
		await say(otto, "s1", "decide A");
		const id = (await otto.needsYou())[0]?.id ?? "";
		let first = "";
		// A is open when the line is read; then it is answered, and the line sent again is chat.
		between(async () => {
			await say(otto, "a1", `/answer ${id} 2`);
			await until(carriedOn, (lines) => lines.length === 1);
			first = await say(otto, "r1", "yes");
		});
		expect(await say(otto, "r1", "yes")).toBe(first);
		expect(first).toMatch(/^heard "yes"/);
		await settle();
		expect(carriedOn()).toEqual([carryingOn(id, 'option 2, "No"')]);
		expect(texts(conversation).filter((line) => line === "owner: yes")).toHaveLength(1);
	});
});

describe("the owner's /dismiss", () => {
	const idOf = (reply: string) => /Needs you ([0-9a-f]{8}) /.exec(reply)?.[1] ?? "";
	const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
	const setup = async (options: Partial<OttoOptions> = {}) => {
		const calls = { count: 0 };
		const held = await openOtto({ models: echoModels({ toolCalls: [ASK], calls }), ...options });
		const carriedOn = () => texts(held.conversation).filter((line) => line.startsWith("otto: Carrying on"));
		return { ...held, calls, carriedOn };
	};
	const dismissed = (id: string) => `Dismissed Needs you ${id}. Nothing was answered or run.`;
	/** An Otto on `file` that stops between storing what `text` came to and telling the waiter. */
	const stopAfterStoring = async (file: string, text: (id: string) => string) => {
		let armings = 0;
		let failAt = Number.POSITIVE_INFINITY;
		const first = await setup({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		const id = idOf(await say(first.otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		failAt = armings + 2;
		await expect(first.otto.say({ sayId: toSayId("d1"), text: text(id) })).rejects.toThrow(/stops here/);
		return { ...first, id };
	};

	it("reads the IDs it names, each once", () => {
		expect(needsYouCommand(" /dismiss a  b\na ")).toEqual({ kind: "dismiss", ids: ["a", "b"] });
		expect(needsYouCommand("/dismiss")).toEqual({ kind: "malformed", command: "dismiss" });
		expect(needsYouCommand("/dismissed a")).toBeUndefined();
	});

	it("closes one without the model: its line stays, and nothing resumes", async () => {
		const { otto, conversation, calls, carriedOn } = await setup();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		const raised = texts(conversation).find((line) => line.startsWith(`otto: [Needs you ${id}`)) ?? "";
		expect(raised).not.toBe("");
		const before = calls.count;
		expect(await say(otto, "d1", `/dismiss ${id}`)).toBe(dismissed(id));
		expect(await otto.needsYou()).toEqual([]);
		expect(await say(otto, "n1", "/needs")).toBe("No Needs you is open.");
		await until(
			() => texts(conversation),
			(lines) => lines.at(-2) === "owner: /needs",
		);
		expect(texts(conversation).slice(-4, -2)).toEqual([`owner: /dismiss ${id}`, `otto: ${dismissed(id)}`]);
		expect(texts(conversation)).toContain(raised);
		expect(conversation.needsYou.value).toEqual([]);
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		await settle();
		expect(calls.count).toBe(before);
		expect(carriedOn()).toEqual([]);
		expect(await say(otto, "d2", "/dismiss")).toMatch(/^Usage: \/dismiss <id>/);
	});

	it("gives each named item its own result, and the same say again its first reply", async () => {
		const { otto, conversation, carriedOn } = await setup();
		const seven = idOf(await say(otto, "s1", "unsure PR 7"));
		const eight = idOf(await say(otto, "s2", "unsure PR 8"));
		const nine = idOf(await say(otto, "s3", "unsure PR 9"));
		await say(otto, "a1", `/answer ${eight} 2`);
		await until(carriedOn, (lines) => lines.length === 1);
		const line = `/dismiss ${seven} ${eight} nope`;
		const reply = await say(otto, "d1", line);
		expect(reply.split("\n")).toEqual([
			dismissed(seven),
			`Needs you ${eight} was already answered, with option 2, "Wait on PR 8": it wasn't dismissed, and the answer stands.`,
			'No Needs you "nope". /needs lists the open ones.',
		]);
		expect((await otto.needsYou()).map(({ id }) => id)).toEqual([nine]);
		expect(await say(otto, "d1", line)).toBe(reply);
		await settle();
		expect(texts(conversation).filter((text) => text === `owner: ${line}`)).toHaveLength(1);
		expect(await say(otto, "d2", `/dismiss ${seven}`)).toBe(
			`Needs you ${seven} was already dismissed: nothing changed.`,
		);
		expect(carriedOn()).toHaveLength(1);
	});

	it("can't be answered after: by a line, a client or a plain reply", async () => {
		const wakes: Wake[] = [];
		const { otto, conversation, carriedOn } = await setup({ wakeHost: async (wake) => void wakes.push(wake) });
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await say(otto, "d1", `/dismiss ${id}`);
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		await settle();
		wakes.length = 0;
		expect(await say(otto, "a1", `/answer ${id} 1`)).toBe(
			`Needs you ${id} was dismissed: this answer changes nothing.`,
		);
		expect(await otto.answer(id, "1")).toMatchObject({ result: "dismissed" });
		const request = { needsYou: id, answer: "1", requestId: "tap-1" };
		expect(await otto.answerRequest(request)).toEqual({ result: "dismissed" });
		expect(await otto.answerRequest(request)).toEqual({ result: "dismissed" });
		expect(await conversation.answerNeedsYou(request, context)).toEqual({ result: "dismissed" });
		expect(wakes).toEqual([]);
		expect(await say(otto, "r1", "Merge PR 7")).toMatch(/^heard "Merge PR 7"/);
		await settle();
		expect(carriedOn()).toEqual([]);
	});

	it("records nothing of a client's answer that a dismissal overtakes", async () => {
		let meanwhile: (() => Promise<unknown>) | undefined;
		const { otto, conversation, calls, carriedOn } = await setup({
			wakeHost: async (wake) => {
				if (!wake.active) return;
				const run = meanwhile;
				meanwhile = undefined;
				await run?.();
			},
		});
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		const before = calls.count;
		// Open when the answer is read, dismissed before it is written.
		let overtook = false;
		meanwhile = async () => {
			await otto.dismissRequest({ needsYou: [id], requestId: "swipe-1" });
			overtook = true;
		};
		const request = { needsYou: id, answer: "1", requestId: "tap-1" };
		expect(await conversation.answerNeedsYou(request, context)).toEqual({ result: "dismissed" });
		expect(overtook).toBe(true);
		await settle();
		expect(texts(conversation).slice(-2)).toEqual([`owner: /dismiss ${id}`, `otto: ${dismissed(id)}`]);
		expect(texts(conversation).filter((line) => line.startsWith("owner: /answer"))).toEqual([]);
		expect(calls.count).toBe(before);
		expect(carriedOn()).toEqual([]);
	});

	it("isn't asked again in the same words, and the model hears why", async () => {
		const { otto } = await setup();
		const id = idOf(await say(otto, "s1", "unsure PR 7"));
		await say(otto, "d1", `/dismiss ${id}`);
		expect(await say(otto, "s2", "unsure PR 7")).toContain(
			`The owner dismissed this without answering it, as Needs you ${id}. Nothing new was asked.`,
		);
		expect(await otto.needsYou()).toEqual([]);
		// Another decision is another ask.
		await say(otto, "s3", "unsure PR 8");
		expect(await otto.needsYou()).toHaveLength(1);
	});

	it("is what `ask_owner` reports when it runs again after a crash, under the ID it had", async () => {
		const registry = createRegistry();
		registry.install(needsYouExtension);
		const harness = await Harness.open(new MemoryStorage(), { models: echoModels(), registry }, context);
		cleanup.push(() => harness.close(context));
		const root = await harness.root(context);
		// What the tool's runtime keeps across a rerun: its memos.
		const memos = new Map<string, unknown>();
		const api = {
			conversationId: root.id,
			now: () => 1,
			memo: async (key: string, value: unknown) => {
				if (!memos.has(key)) memos.set(key, value);
				return memos.get(key);
			},
			conversation: async () => root,
			commit: root.commit.bind(root),
		} as unknown as Parameters<typeof askOwner.execute>[1];
		const args = { decision: "Merge?", options: ["Yes", "No"], reasoning: "Unsure." };
		const run = async () => JSON.stringify(await askOwner.execute(args, api, context));
		expect(await run()).toContain("Asked the owner: Needs you ");
		// Still open, a rerun says the same.
		expect(await run()).toContain("Asked the owner: Needs you ");
		const id = String(memos.get("needs-you.id"));
		await root.commit((tx) => dismissNeedsYou(tx, id), context);
		const rerun = await run();
		expect(rerun).toContain(
			`The owner dismissed this without answering it, as Needs you ${id}. Nothing new was asked.`,
		);
		expect(rerun).not.toContain("When the owner answers");
		const items = await root.commit(async (tx) => (await tx.doc(NeedsYou)).items.length, context);
		expect(items).toBe(1);
	});

	it("resumes nothing after a restart, also when the process stopped before the waiter was told", async () => {
		const file = sqliteFile();
		const first = await stopAfterStoring(file, (id) => `/dismiss ${id}`);
		expect(await first.otto.needsYou()).toEqual([]);
		await first.close();
		const { otto, calls, carriedOn, close } = await setup({ storage: await openNodeSqliteStorage(file) });
		await otto.resume();
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		await settle();
		expect(calls.count).toBe(0);
		expect(carriedOn()).toEqual([]);
		expect(await say(otto, "d1", `/dismiss ${first.id}`)).toBe(dismissed(first.id));
		await close();
		const entries = await recordedEntries(file);
		expect(entries.filter(({ kind }) => kind === NEEDS_YOU_RESUME_ENTRY)).toEqual([]);
	});

	it("gives a client's dismissal sent again after a restart its first results, and writes no second line", async () => {
		const file = sqliteFile();
		let armings = 0;
		let failAt = Number.POSITIVE_INFINITY;
		const first = await setup({
			storage: await openNodeSqliteStorage(file),
			wakeHost: async (wake) => {
				if (wake.active && ++armings === failAt) throw new Error("the process stops here");
			},
		});
		const seven = idOf(await say(first.otto, "s1", "unsure PR 7"));
		const eight = idOf(await say(first.otto, "s2", "unsure PR 8"));
		await vi.waitFor(() => expect(first.otto.wake()).toEqual({ active: false }));
		// Stopped after the dismissal is stored: the client never hears its results.
		failAt = armings + 2;
		const request = { needsYou: [seven], requestId: "tap-1" };
		await expect(first.conversation.dismissNeedsYou(request, context)).rejects.toThrow();
		await first.close();

		const { otto, conversation, calls, carriedOn } = await setup({ storage: await openNodeSqliteStorage(file) });
		for (let i = 0; i < 2; i++) {
			expect(await conversation.dismissNeedsYou(request, context)).toEqual([{ needsYou: seven, result: "dismissed" }]);
		}
		expect((await otto.needsYou()).map(({ id }) => id)).toEqual([eight]);
		expect(await conversation.needsYouStatus({ needsYou: [seven, eight] }, context)).toEqual([
			{ needsYou: seven, status: "dismissed" },
			{ needsYou: eight, status: "open" },
		]);
		await settle();
		expect(texts(conversation).filter((line) => line.startsWith("owner: /dismiss"))).toEqual([
			`owner: /dismiss ${seven}`,
		]);
		expect(calls.count).toBe(0);
		expect(carriedOn()).toEqual([]);
	});

	it("leaves an answer taken and not yet delivered, which still resumes the work once", async () => {
		const file = sqliteFile();
		const first = await stopAfterStoring(file, (id) => `/answer ${id} 2`);
		expect(await say(first.otto, "d2", `/dismiss ${first.id}`)).toContain(
			`Needs you ${first.id} was already answered, with option 2, "Wait on PR 7"`,
		);
		await first.close();
		const { carriedOn } = await setup({ storage: await openNodeSqliteStorage(file) });
		await until(carriedOn, (lines) => lines.length > 0);
		await settle();
		expect(carriedOn()).toEqual([carryingOn(first.id, 'option 2, "Wait on PR 7"')]);
	});

	it.each(["/answer first", "/dismiss first"])(
		"goes by whichever closes it first, said together: %s",
		async (order) => {
			const { otto, carriedOn } = await setup();
			const id = idOf(await say(otto, "s1", "unsure PR 7"));
			const answer = () => say(otto, "a1", `/answer ${id} 2`);
			const dismiss = () => say(otto, "d1", `/dismiss ${id}`);
			const replies = await Promise.all(order === "/answer first" ? [answer(), dismiss()] : [dismiss(), answer()]);
			const answered = replies.some((reply) => reply.startsWith("Answered "));
			expect(replies.some((reply) => reply === dismissed(id))).toBe(!answered);
			await settle();
			await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
			expect(carriedOn()).toHaveLength(answered ? 1 : 0);
		},
	);
});
