import { describe, expect, it } from "vitest";
import { GATE_OPTIONS } from "../src/gate.ts";
import type { NeedsYouItem } from "../src/needs-you.ts";
import { plainReply } from "../src/plain-reply.ts";

const item = (id: string, options: readonly string[]): NeedsYouItem => ({
	id,
	decision: "What now?",
	options: [...options],
	reasoning: "Unsure.",
	askedAt: 0,
});
const GATED = item("1a2b3c4d", GATE_OPTIONS);
const GATED_TOO = item("deadbeef", GATE_OPTIONS);
const PLAIN = item("0f0f0f0f", ["Merge PR 7", "Wait on PR 7"]);
const answer = (id: string, option: number) => ({ kind: "answer", id, option });
const WHICH = { kind: "which" };

describe("a plain reply with one gated Needs you open", () => {
	it.each([
		"go ahead",
		"Go ahead!",
		"  GO AHEAD.  ",
		"yes",
		"yes, go ahead",
		"Yes. Go ahead, please",
		"ok, go ahead",
		"“go ahead”",
		"go-ahead",
		"Yes, (go ahead)!",
		"“Yes”, *go ahead*",
		"(1)",
		"1.",
		"ok, 1",
		"do it",
		"1",
		"option 1",
		"go ahead with 1a2b3c4d",
		"yes to Needs you 1A2B3C4D",
	])("takes %j as the go-ahead", (line) => {
		expect(plainReply(line, [GATED])).toEqual(answer(GATED.id, 1));
	});

	it.each([
		"don't",
		"Don’t!",
		"dont",
		"do not",
		"no",
		"No.",
		"no, don't",
		"no thanks",
		"don't do it",
		"2",
		"no to 1a2b3c4d",
	])("takes %j as don't", (line) => {
		expect(plainReply(line, [GATED])).toEqual(answer(GATED.id, 2));
	});

	it.each([
		"",
		"...",
		"ok",
		"sure",
		"thanks",
		"what's the status of ticket 7?",
		"sounds risky",
		"go ahead?",
		"yes?",
		"yes, but not yet",
		"no, go ahead",
		"yes, don't",
		"no problem",
		"not sure",
		"go ahead and check #7",
		"sure, go for it and also check #7",
		"don't stop, go ahead",
		"3",
		"0",
		"-1",
		"1.5",
		".1",
		"(.1)",
		"ok, .1",
		"..1",
		"–1",
		"yes (no)",
		"1 2",
		"#1",
		"1a2b3c4d",
		"what is 1a2b3c4d?",
		"go ahead with 99999999",
		"go ahead with x1a2b3c4d",
	])("leaves %j to the model", (line) => {
		expect(plainReply(line, [GATED])).toBeUndefined();
	});

	it("reads a long line of phrases at once", () => {
		expect(plainReply(`${"yes go ahead ".repeat(5_000)}x`, [GATED])).toBeUndefined();
	});
});

describe("a plain reply to an ordinary Needs you", () => {
	it.each([
		["merge pr 7", 1],
		["Wait on PR 7, please.", 2],
		["2", 2],
		["0f0f0f0f: 2", 2],
	])("takes %j, an option's text or number", (line, option) => {
		expect(plainReply(line, [PLAIN])).toEqual(answer(PLAIN.id, option));
	});

	it.each(["go ahead", "yes", "no", "merge", "merge PR 8"])("leaves %j to the model, as no option says so", (line) => {
		expect(plainReply(line, [PLAIN])).toBeUndefined();
	});

	it("takes a yes or no when one option is each, and no other mapping", () => {
		expect(plainReply("go ahead", [item("a", ["No", "Yes"])])).toEqual(answer("a", 2));
		expect(plainReply("nope", [item("a", ["Yes", "No", "Later"])])).toEqual(answer("a", 2));
		expect(plainReply("yep", [item("a", ["Yes", "Go ahead", "No"])])).toBeUndefined();
		expect(plainReply("yes", [item("a", ["Go ahead", "Wait"])])).toBeUndefined();
	});

	it("asks which when the line is one option's text and another's number", () => {
		expect(plainReply("2", [item("a", ["2", "5"])])).toEqual(WHICH);
		expect(plainReply("5", [item("a", ["2", "5"])])).toEqual(answer("a", 2));
	});
});

describe("a plain reply with several Needs you open", () => {
	const open = [GATED, GATED_TOO, PLAIN];

	it.each(["go ahead", "yes", "don't", "2", "merge PR 7", "go ahead with 1a2b3c4d and deadbeef"])(
		"asks which one %j means",
		(line) => {
			expect(plainReply(line, open)).toEqual(WHICH);
		},
	);

	it.each([
		["go ahead with deadbeef", GATED_TOO.id, 1],
		["1a2b3c4d 2", GATED.id, 2],
		["don't do it for deadbeef.", GATED_TOO.id, 2],
		["option 1 for 0f0f0f0f", PLAIN.id, 1],
	])("takes %j as the answer to the one it names", (line, id, option) => {
		expect(plainReply(line, open)).toEqual(answer(id, option));
	});

	it.each(["sounds risky", "why 1a2b3c4d?", "yes to 0f0f0f0f"])("leaves %j to the model", (line) => {
		expect(plainReply(line, open)).toBeUndefined();
	});

	it("has nothing to answer when none is open", () => {
		expect(plainReply("go ahead", [])).toBeUndefined();
	});
});
