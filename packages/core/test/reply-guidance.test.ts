import type { TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryReads } from "../src/factory.ts";
import { Otto } from "../src/otto.ts";
import { type ActivityData, type JudgmentEvent, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** A Monday, and the next weekday's 09:00 UTC. */
const MONDAY = Date.parse("2026-12-21T09:00:00.000Z");
const TUESDAY_NINE = Date.parse("2026-12-22T09:00:00.000Z");
const KEY = "geut-otto-7-0badc0de";
const updatedAt = "2026-12-21T12:00:00.000Z";

const QUESTION: JudgmentEvent = {
	revision: 1,
	ticket: KEY,
	kind: "question",
	identity: "0".repeat(64),
	data: {
		ticket: {
			key: KEY,
			displayRef: "geut/otto#7",
			title: "Ticket 7",
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 0, total: 1, current: null },
			updatedAt,
		},
		attention: [{ kind: "agent_question", status: "open", question: "Which storage?" }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
	readAt: MONDAY,
};

const ACTIVITY: ActivityData = {
	tickets: [
		{
			key: KEY,
			displayRef: "geut/otto#7",
			title: "Ticket 7",
			stage: "work",
			status: "active",
			statusReason: null,
			needsUser: false,
			updatedAt,
			finishedAt: null,
			pullRequest: null,
		},
	],
	more: false,
	stats: {
		started: 1,
		handedOff: 0,
		mergeRate: null,
		costUsd: 0,
		neededAPerson: 0,
		outcomes: { merged: 0, abandoned: 0, cancelled: 0, open: 0, unknown: 0 },
		interventions: { questions: 0, replies: 0, limitPauses: 0, stops: 0, manualRetries: 0, manualCompletes: 0 },
		medianMs: { lead: null, factory: null, waiting: null, handoffToMerge: null },
	},
};
const factory: FactoryReads = {
	read: async (name) =>
		name === "activity"
			? { ok: true, data: ACTIVITY }
			: { ok: false, failure: { kind: "factory_error", type: "internal", status: 500 } },
};

async function openOtto() {
	const clock = { now: MONDAY };
	const requests: TranscriptContext[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({
			requests,
			toolCalls: [
				{
					line: /^unsure/,
					tool: "ask_owner",
					args: { decision: "Merge it?", options: ["Merge", "Wait"], reasoning: "Its tests are flaky." },
				},
			],
		}),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		now: () => clock.now,
		factory,
	});
	cleanup.push(() => otto.close());
	return { otto, clock, requests };
}

const textOf = (content: unknown) =>
	typeof content === "string" ? content : (content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
/** What the model was last asked in a request: a line, or what Otto tells it. */
const asked = (request: TranscriptContext) =>
	textOf(request.messages.findLast((message) => message.role === "user")?.content);
/** The `otto` section as the model has it in a request: the latest one sent. */
const guidanceOf = ({ messages }: TranscriptContext) =>
	messages
		.flatMap((message) => (message.role === "system" && message.sections?.otto ? [message.sections.otto] : []))
		.at(-1);
const isSummary = ({ messages }: TranscriptContext) =>
	messages[0]?.role === "system" && textOf(messages[0].content).startsWith("You are a context summarization assistant");

function expectGuidance(request: TranscriptContext | undefined) {
	const guidance = request && guidanceOf(request);
	expect(guidance).toMatch(/lead with the answer or current status/i);
	expect(guidance).toMatch(/short paragraphs or bullets/i);
	expect(guidance).toMatch(/facts, blockers and next actions before/i);
	expect(guidance).toMatch(/keep important caveats/i);
	expect(guidance).toMatch(/GitHub issues and pull requests as labeled Markdown links/);
	expect(guidance).toContain("[#56 — Phone approvals](https://github.com/geut/otto/issues/56)");
	expect(guidance).toMatch(/never bare URLs or raw HTML/i);
}

/**
 * Every request in which Otto writes as itself. Not a compaction's: its summary is for the model, never a reply, and
 * has a format of its own.
 */
describe("the guidance for replies that are easy to scan, with labeled GitHub links", () => {
	it("is in the request for a line, a tool's result, a judgment event, a Needs you resume and a Digest", async () => {
		const { otto, clock, requests } = await openOtto();
		const reached = (prompt: RegExp) =>
			vi.waitFor(() => expect(requests.some((request) => prompt.test(asked(request)))).toBe(true));

		await otto.say({ sayId: toSayId("s1"), text: "hello" });
		await otto.say({ sayId: toSayId("s2"), text: "unsure" });
		await otto.judge(QUESTION);
		await reached(/^A judgment event /);
		const [item] = await otto.needsYou();
		await otto.answer(item?.id ?? "", "2");
		await reached(/^The owner answered Needs you /);
		await otto.say({ sayId: toSayId("s3"), text: "/digest weekdays 09:00 UTC" });
		clock.now = TUESDAY_NINE;
		await otto.digestIfDue();
		await reached(/^Your Digest of /);

		expect(requests.some(({ messages }) => messages.at(-1)?.role === "toolResult")).toBe(true);
		for (const request of requests) expectGuidance(request);
	});

	it("is still in the request for a reply after a compaction", async () => {
		const { otto, requests } = await openOtto();
		// Each line comes back in its answer: together they outgrow the model's context window.
		for (let i = 0; i < 6; i++) {
			await otto.say({ sayId: toSayId(`long-${i}`), text: `${i} ${"word ".repeat(16_000)}` });
		}
		await vi.waitFor(() => expect(requests.some(isSummary)).toBe(true));
		// The summary is placed once Otto has no work left.
		await vi.waitFor(() => expect(otto.wake()).toEqual({ active: false }));
		await otto.say({ sayId: toSayId("after"), text: "hello" });

		const after = requests.find((request) => asked(request) === "hello");
		expect(JSON.stringify(after)).toContain("Talk with the owner.");
		for (const request of requests.filter((each) => !isSummary(each))) expectGuidance(request);
	});
});
