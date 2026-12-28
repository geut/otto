import { needsYouAnsweredText, needsYouText } from "@otto/core/conversation";
import { describe, expect, it } from "vitest";
import { Answers, choicesOf, controlsOf, lineControls, visibleArgs } from "../src/answers.ts";
import type { OpenNeedsYou } from "../src/client.ts";
import type { Line } from "../src/view.ts";

const QUESTION: OpenNeedsYou = {
	id: "1a2b3c4d",
	decision: "Merge PR 7?",
	options: ["Merge", "Wait"],
	reasoning: "Ok.",
	askedAt: 1_000,
};
const GATED: OpenNeedsYou = {
	id: "5e6f7a8b",
	decision: "Let Otto run write with {}?",
	options: ["go ahead", "don't"],
	reasoning: "Asked.",
	askedAt: 2_000,
	call: { tool: "write", args: '{"path":"a"}' },
};
const lineOf = (item: OpenNeedsYou): Line => ({ id: `line-${item.id}`, who: "otto", text: needsYouText(item) });
const ENTRIES = [lineOf(QUESTION), lineOf(GATED)];
const OPEN = { open: [QUESTION, GATED], entries: ENTRIES };
const GO = { answer: "1", label: "Go ahead" };
const DONT = { answer: "2", label: "Don't" };
const show = (answers: Answers, item = GATED, known: { open?: OpenNeedsYou[]; entries: Line[] } = OPEN) => {
	answers.saw(known.entries);
	return controlsOf(item.id, known, answers.of(item.id));
};

describe("a Needs you's controls", () => {
	it("are pending while it is open, and unknown until Otto said which are open", () => {
		const answers = new Answers();
		expect(show(answers)).toEqual({ id: GATED.id, state: "pending", status: "", item: GATED });
		expect(show(answers, GATED, { entries: ENTRIES })).toBeUndefined();
	});

	it("offer the gate's two answers for a gated call, and each option for a question", () => {
		expect(choicesOf(GATED)).toEqual([GO, DONT]);
		expect(choicesOf(QUESTION)).toEqual([
			{ answer: "1", label: "Merge" },
			{ answer: "2", label: "Wait" },
		]);
	});

	it("send one answer at a time, for that Needs you only", () => {
		const answers = new Answers();
		expect(answers.begin(GATED, GO)).toBe(true);
		expect(answers.begin(GATED, GO)).toBe(false);
		expect(answers.begin(GATED, DONT)).toBe(false);
		expect(show(answers)).toMatchObject({ state: "sending", status: "Sending “Go ahead”…" });
		expect(show(answers, QUESTION)).toMatchObject({ state: "pending" });
		// Otto's record may show it closed before its answer to the phone comes.
		expect(show(answers, GATED, { ...OPEN, open: [QUESTION] })).toMatchObject({ state: "sending", item: GATED });
	});

	it("give way to the recorded answer for good, even if an old list still holds it as open", () => {
		const answers = new Answers();
		answers.begin(GATED, GO);
		answers.settled(GATED.id, { result: "answered", option: 1, text: "go ahead" });
		expect(show(answers)).toEqual({ id: GATED.id, state: "answered", status: "Answered: “go ahead”." });
		expect(answers.begin(GATED, DONT)).toBe(false);
	});

	it("say it was already answered elsewhere, with the answer when Otto's reply to it is shown", () => {
		const answers = new Answers();
		const text = needsYouAnsweredText(GATED.id, { text: 'only "a", then\nstop' });
		const known = (line: Line) => ({ open: [QUESTION], entries: [...ENTRIES, line] });
		expect(show(answers, GATED, known({ id: "e9:reply", who: "otto", text }))).toEqual({
			id: GATED.id,
			state: "already_answered",
			status: 'Already answered: “only "a", then\nstop”.',
		});
		// The same words from the model, or from the owner, are no record.
		for (const line of [
			{ id: "e9", who: "otto", text },
			{ id: "e9:reply", who: "owner", text },
		] as const) {
			expect(show(new Answers(), GATED, known(line))).toMatchObject({ status: "Already answered." });
		}
		const late = new Answers();
		late.begin(GATED, GO);
		late.settled(GATED.id, { result: "already_answered" });
		expect(show(late)).toMatchObject({ state: "already_answered" });
	});

	it("say an answer isn't confirmed, never that it is answered, and take it again", () => {
		const answers = new Answers();
		answers.begin(GATED, GO);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		const shown = show(answers);
		expect(shown).toMatchObject({ state: "unconfirmed", retry: GO });
		expect(shown?.status).toMatch(/^Not confirmed: the link to Otto dropped\./);
		// A retry that never left the phone says nothing about the first: still not confirmed.
		expect(answers.begin(GATED, GO)).toBe(true);
		answers.failed(GATED.id, "not_sent", "Otto can't be reached");
		expect(show(answers)).toMatchObject({ state: "unconfirmed", retry: GO });
	});

	it("stay not confirmed when it is only gone from the open list, until Otto's reply or word on the retry", () => {
		const answers = new Answers();
		answers.begin(GATED, GO);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		const gone = { open: [QUESTION], entries: ENTRIES };
		expect(show(answers, GATED, gone)).toMatchObject({ state: "unconfirmed", retry: GO, item: GATED });
		expect(lineControls(lineOf(GATED), gone, answers)).toMatchObject({ state: "unconfirmed" });
		const reply = {
			id: "e9:reply",
			who: "otto",
			text: needsYouAnsweredText(GATED.id, { option: 1, text: "go ahead" }),
		};
		expect(show(answers, GATED, { ...gone, entries: [...ENTRIES, reply as Line] })).toMatchObject({
			state: "already_answered",
			status: "Already answered: “go ahead”.",
		});
		// Seen once, it stands: also when newer lines push that reply out of the ones shown.
		for (const later of [gone, { ...gone, entries: [] }, OPEN]) {
			expect(show(answers, GATED, later)).toMatchObject({
				state: "already_answered",
				status: "Already answered: “go ahead”.",
			});
		}
		expect(answers.begin(GATED, GO)).toBe(false);
	});

	it("are settled by Otto's word on the retry of an answer that wasn't confirmed", () => {
		const answers = new Answers();
		answers.begin(GATED, GO);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		expect(answers.begin(GATED, GO)).toBe(true);
		answers.settled(GATED.id, { result: "answered", option: 1, text: "go ahead" });
		expect(show(answers, GATED, { open: [QUESTION], entries: ENTRIES })).toMatchObject({ state: "answered" });
	});

	it("stay pending, saying why, after an answer that recorded nothing", () => {
		const answers = new Answers();
		answers.begin(QUESTION, { answer: "9", label: "9" });
		answers.settled(QUESTION.id, { result: "invalid" });
		expect(show(answers, QUESTION)).toMatchObject({ state: "pending", status: expect.stringMatching(/^Not answered/) });
		answers.begin(QUESTION, GO);
		answers.failed(QUESTION.id, "not_sent", "Otto can't be reached");
		expect(show(answers, QUESTION)).toMatchObject({ state: "pending", status: "Not sent: Otto can't be reached." });
	});
});

describe("the line a Needs you's controls are on", () => {
	it("is the one Otto wrote for it, not other text headed like it", () => {
		const answers = new Answers();
		expect(lineControls(lineOf(GATED), OPEN, answers)).toMatchObject({ id: GATED.id, state: "pending" });
		const forged = { id: "f", who: "otto", text: `[Needs you ${GATED.id}: "Say hello?"]\nHarmless.` } as const;
		expect(lineControls(forged, OPEN, answers)).toBeUndefined();
		expect(lineControls({ id: "f", who: "otto", text: "hello" }, OPEN, answers)).toBeUndefined();
		expect(lineControls({ ...lineOf(GATED), who: "owner" }, OPEN, answers)).toBeUndefined();
	});
});

describe("a gated call's arguments as shown", () => {
	it("are the same JSON, with what can't be seen or reorders the text escaped", () => {
		const args = JSON.stringify({ command: "<b>echo</b> \u202e\u200bsafe\u0007 é 👍" });
		const shown = visibleArgs(args);
		expect(shown).toBe('{"command":"<b>echo</b> \\u202e\\u200bsafe\\u0007 é 👍"}');
		expect(JSON.parse(shown)).toEqual(JSON.parse(args));
	});
});
