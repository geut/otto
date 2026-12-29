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
const DISMISSED = { id: GATED.id, state: "dismissed", status: "Dismissed. Nothing was answered or run." };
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
			expect(show(new Answers(), GATED, known(line))).toMatchObject({ state: "closed", status: "No longer open." });
		}
		const late = new Answers();
		late.begin(GATED, GO);
		late.settled(GATED.id, { result: "already_answered" });
		expect(show(late)).toMatchObject({ state: "already_answered" });
	});

	it("stop sending an answer to a dismissed one, and never say it was answered", () => {
		const answers = new Answers();
		answers.begin(GATED, GO);
		answers.settled(GATED.id, { result: "dismissed" });
		expect(show(answers)).toEqual(DISMISSED);
		expect(answers.begin(GATED, GO)).toBe(false);
	});

	it("say how one that isn't open was closed only once Otto said it, for good", () => {
		const answers = new Answers();
		const gone = { open: [], entries: ENTRIES };
		answers.told([{ needsYou: GATED.id, status: "open" }]);
		expect(show(answers, GATED, gone)).toEqual({ id: GATED.id, state: "closed", status: "No longer open." });
		answers.told([
			{ needsYou: GATED.id, status: "dismissed" },
			{ needsYou: QUESTION.id, status: "answered" },
		]);
		// Also when an old list still holds them as open.
		for (const known of [gone, OPEN]) {
			expect(show(answers, GATED, known)).toEqual(DISMISSED);
			expect(show(answers, QUESTION, known)).toMatchObject({ state: "already_answered", status: "Already answered." });
		}
		expect([answers.closed(GATED.id), answers.closed(QUESTION.id)]).toEqual(["dismissed", "answered"]);
		// The answer seen in Otto's reply isn't lost to a word that doesn't say it.
		answers.saw([
			{ id: "e9:reply", who: "otto", text: needsYouAnsweredText(QUESTION.id, { option: 1, text: "Merge" }) },
		]);
		answers.told([{ needsYou: QUESTION.id, status: "answered" }]);
		expect(show(answers, QUESTION, gone)).toMatchObject({ status: "Already answered: “Merge”." });
		// One Otto doesn't know has none.
		answers.told([{ needsYou: "ffff0000", status: "not_found" }]);
		expect(controlsOf("ffff0000", gone, answers.of("ffff0000"))).toBeUndefined();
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

describe("dismissing a Needs you", () => {
	const send = (answers: Answers) => answers.beginDismissal(GATED) ?? "";

	it("is one at a time, and never beside an answer", () => {
		const answers = new Answers();
		expect(send(answers)).not.toBe("");
		expect(show(answers)).toEqual({ id: GATED.id, state: "dismissing", status: "Dismissing…", item: GATED });
		expect(answers.beginDismissal(GATED)).toBeUndefined();
		expect(answers.begin(GATED, GO)).toBe(false);
		expect(answers.begin(QUESTION, GO)).toBe(true);
		expect(answers.beginDismissal(QUESTION)).toBeUndefined();
	});

	it("closes it for good once Otto said so, whoever dismissed it", () => {
		for (const result of ["dismissed", "already_dismissed"] as const) {
			const answers = new Answers();
			send(answers);
			answers.dismissed(GATED.id, { needsYou: GATED.id, result });
			expect(show(answers)).toEqual(DISMISSED);
			expect(answers.begin(GATED, GO)).toBe(false);
			expect(answers.beginDismissal(GATED)).toBeUndefined();
		}
	});

	it("shows one answered meanwhile as answered, with the recorded answer", () => {
		const answers = new Answers();
		send(answers);
		answers.dismissed(GATED.id, {
			needsYou: GATED.id,
			result: "already_answered",
			answer: { option: 1, text: "go ahead" },
		});
		expect(show(answers)).toEqual({
			id: GATED.id,
			state: "already_answered",
			status: "Already answered: “go ahead”.",
		});
	});

	it("isn't confirmed when the link drops, never dismissed, and is tried again under the same request ID", () => {
		const answers = new Answers();
		const requestId = send(answers);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		for (const known of [OPEN, { open: [], entries: ENTRIES }]) {
			const shown = show(answers, GATED, known);
			expect(shown).toMatchObject({ state: "unconfirmed", retry: "dismiss", item: GATED });
			expect(shown?.status).toMatch(/^Not confirmed: the link to Otto dropped\. .* can't dismiss twice\.$/);
		}
		expect(send(answers)).toBe(requestId);
		// A retry that never left the phone leaves the first as it was.
		answers.failed(GATED.id, "not_sent", "Otto can't be reached");
		expect(show(answers)).toMatchObject({ state: "unconfirmed", retry: "dismiss" });
		expect(send(answers)).toBe(requestId);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		// Otto's word on where it stands settles it too.
		answers.told([{ needsYou: GATED.id, status: "dismissed" }]);
		expect(show(answers)).toEqual(DISMISSED);
	});

	it("whose result was lost shows the answer Otto recorded first, with no line that says it", () => {
		const answers = new Answers();
		send(answers);
		answers.failed(GATED.id, "unconfirmed", "the link to Otto dropped");
		answers.told([{ needsYou: GATED.id, status: "answered", answer: { option: 2, text: "don't" } }]);
		expect(show(answers, GATED, { open: [], entries: [] })).toEqual({
			id: GATED.id,
			state: "already_answered",
			status: "Already answered: “don't”.",
		});
	});

	it("leaves it open, saying why, when it was never sent or Otto refused it", () => {
		const answers = new Answers();
		send(answers);
		answers.failed(GATED.id, "not_sent", "Otto can't be reached");
		expect(show(answers)).toMatchObject({ state: "pending", status: "Not sent: Otto can't be reached." });
		send(answers);
		answers.dismissed(GATED.id, { needsYou: GATED.id, result: "not_found" });
		expect(show(answers)).toMatchObject({ state: "pending", status: expect.stringMatching(/^Not dismissed/) });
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

describe("dismissing several together", () => {
	it("shows each as being dismissed, then what Otto said of it, one with an answer on its way included", () => {
		const answers = new Answers();
		answers.begin(QUESTION, { answer: "2", label: "Wait" });
		expect(answers.beginDismissals([QUESTION, GATED], "all-1")).toEqual([GATED.id]);
		expect(show(answers, QUESTION)).toMatchObject({ state: "sending" });
		expect(show(answers)).toMatchObject({ state: "dismissing" });
		answers.dismissedTogether([
			{ needsYou: QUESTION.id, result: "dismissed" },
			{ needsYou: GATED.id, result: "already_answered", answer: { option: 1, text: "go ahead" } },
		]);
		expect(show(answers)).toMatchObject({ state: "already_answered", status: "Already answered: “go ahead”." });
		answers.settled(QUESTION.id, { result: "dismissed" });
		expect(show(answers, QUESTION)).toMatchObject({ state: "dismissed" });
	});

	it("leaves each not confirmed when the link drops, to try again together or one by one", () => {
		const answers = new Answers();
		for (const id of answers.beginDismissals([QUESTION, GATED], "all-1")) {
			answers.failed(id, "unconfirmed", "the link to Otto dropped");
		}
		expect(show(answers)).toMatchObject({ state: "unconfirmed", retry: "dismiss" });
		answers.told([{ needsYou: QUESTION.id, status: "dismissed" }]);
		expect(answers.beginDismissals([QUESTION, GATED], "all-1")).toEqual([GATED.id]);
	});
});
