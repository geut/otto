import { describe, expect, it } from "vitest";
import { Answers } from "../src/answers.ts";
import type { OpenNeedsYou } from "../src/client.ts";
import { pickerEntries, pickerText, step, suggestionsFor } from "../src/picker.ts";

const NOW = 10 * 60_000;
const question = (id: string, askedAt: number): OpenNeedsYou => ({
	id,
	decision: "Merge PR 7?",
	options: ["Merge", "Wait"],
	reasoning: "Ok.",
	askedAt,
});
const GATED: OpenNeedsYou = {
	id: "5e6f7a8b",
	decision: "Let Otto run write with {\u202e}?",
	options: ["go ahead", "don't"],
	reasoning: "Asked.",
	askedAt: NOW - 5 * 60_000,
	call: { tool: "write", args: "{}" },
};
const commands = (text: string) => suggestionsFor(text).map(({ command }) => command);

describe("the composer's suggestions", () => {
	it("are the commands that start as the text does", () => {
		expect(commands("/")).toEqual(["/answer", "/needs"]);
		expect(commands("/an")).toEqual(["/answer"]);
		expect(commands("/answer")).toEqual(["/answer"]);
	});

	it("are none for any other text, a whole /answer line included", () => {
		for (const text of ["", "answer", " /", "/x", "/answer 1a2b3c4d 1", "/answer ", "say /answer", "/\n"]) {
			expect(commands(text)).toEqual([]);
		}
	});

	it("are walked with the arrow keys, round the ends", () => {
		expect([step(0, 1, 2), step(1, 1, 2), step(0, -1, 2)]).toEqual([1, 0, 1]);
	});
});

describe("the picker's entries", () => {
	it("are every open item, oldest first, with its kind, when it was asked and its ID", () => {
		const open = [question("bbbbbbbb", NOW - 60_000), GATED, question("aaaaaaaa", NOW - 60_000)];
		expect(pickerEntries(open, new Answers(), NOW)).toEqual([
			{
				id: GATED.id,
				decision: "Let Otto run write with {\\u202e}?",
				about: "Gated call: write · asked 5 minutes ago · 5e6f7a8b",
			},
			{ id: "bbbbbbbb", decision: "Merge PR 7?", about: "Question · asked 1 minute ago · bbbbbbbb" },
			{ id: "aaaaaaaa", decision: "Merge PR 7?", about: "Question · asked 1 minute ago · aaaaaaaa" },
		]);
	});

	it("say when an answer is on its way or not confirmed, and leave once it is recorded", () => {
		const answers = new Answers();
		const about = () => pickerEntries([GATED], answers, NOW).map((entry) => entry.about.split(" · ")[3]);
		expect(about()).toEqual([undefined]);
		answers.begin(GATED, { answer: "1", label: "Go ahead" });
		expect(about()).toEqual(["sending your answer"]);
		answers.failed(GATED.id, "unconfirmed", "the link dropped");
		expect(about()).toEqual(["your answer isn't confirmed"]);
		answers.begin(GATED, { answer: "1", label: "Go ahead" });
		answers.settled(GATED.id, { result: "answered", option: 1, text: "go ahead" });
		expect(about()).toEqual([]);
	});

	it("are counted above the list, which says when there is nothing to answer", () => {
		const entries = pickerEntries([GATED, question("aaaaaaaa", NOW)], new Answers(), NOW);
		expect(pickerText(entries, true)).toBe("2 Needs you items are open. Choose one to answer.");
		expect(pickerText(entries.slice(1), true)).toBe("1 Needs you is open. Choose one to answer.");
		expect(pickerText([], true)).toBe("There is nothing to answer: no Needs you is open.");
		expect(pickerText([], false)).toContain("Otto can't be reached now");
		expect(pickerText(undefined, false)).toBe("Otto hasn't said yet which Needs you items are open.");
	});
});
