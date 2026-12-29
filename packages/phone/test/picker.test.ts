import { describe, expect, it } from "vitest";
import { Answers } from "../src/answers.ts";
import type { OpenNeedsYou } from "../src/client.ts";
import { DismissAll, dismissedText, pickerEntries, pickerText, step, suggestionsFor } from "../src/picker.ts";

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

	it("say when a dismissal is on its way or not confirmed, and leave once Otto dismissed it", () => {
		const answers = new Answers();
		const about = () => pickerEntries([GATED], answers, NOW).map((entry) => entry.about.split(" · ")[3]);
		answers.beginDismissal(GATED);
		expect(about()).toEqual(["dismissing it"]);
		answers.failed(GATED.id, "unconfirmed", "the link dropped");
		expect(about()).toEqual(["your dismissal isn't confirmed"]);
		answers.told([{ needsYou: GATED.id, status: "dismissed" }]);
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

describe("Dismiss all", () => {
	const WHY = "the link to Otto dropped before Otto confirmed it";
	const two = () => new DismissAll([GATED, question("aaaaaaaa", NOW)]);

	it("says exactly how many will close, and that nothing is answered or run", () => {
		expect(two().view(true)).toEqual({
			text: "2 Needs you items will close. They won't be answered or run, and nothing changes in Factory.",
			send: "Dismiss 2 items",
			off: false,
			leave: "Cancel",
		});
		expect(new DismissAll([GATED]).view(true)).toMatchObject({
			text: "1 Needs you will close. It won't be answered or run, and nothing changes in Factory.",
			send: "Dismiss 1 item",
		});
		expect(two().view(false)).toMatchObject({ text: expect.stringMatching(/can't be reached now\.$/), off: true });
	});

	it("covers the items listed when it was opened, whatever is raised after", () => {
		const open = [GATED];
		const all = new DismissAll(open);
		open.push(question("aaaaaaaa", NOW));
		expect(all.ids).toEqual([GATED.id]);
		expect(all.view(true).text).toMatch(/^1 Needs you /);
	});

	it("is sent once at a time, and never again once Otto said what came of it", () => {
		const all = two();
		expect([all.begin(), all.begin(), all.sending]).toEqual([true, false, true]);
		expect(all.view(true)).toMatchObject({ text: "Dismissing these 2 Needs you items…", off: true, leave: "Close" });
		all.settled(all.ids.map((needsYou) => ({ needsYou, result: "dismissed" })));
		expect(all.begin()).toBe(false);
		const view = all.view(true);
		expect(view).toMatchObject({ text: "Dismissed 2 Needs you items. Nothing was answered or run.", leave: "Close" });
		expect(view.send).toBeUndefined();
	});

	it("isn't confirmed when the link drops, also after a try that never left the phone, and can be tried again", () => {
		const all = two();
		all.begin();
		all.failed("not_sent", "Otto can't be reached");
		expect(all.view(true)).toMatchObject({
			text: "Not sent: Otto can't be reached. Nothing was dismissed.",
			send: "Try again",
			off: false,
		});
		for (const outcome of ["unconfirmed", "not_sent"] as const) {
			expect(all.begin()).toBe(true);
			all.failed(outcome, outcome === "unconfirmed" ? WHY : "Otto can't be reached");
			expect(all.view(true)).toMatchObject({
				text: `Not confirmed: ${WHY}. Otto may or may not have dismissed these 2 Needs you items. Trying again can't dismiss twice.`,
				send: "Try again",
			});
		}
		expect(all.view(false).off).toBe(true);
	});

	it("is unconfirmed only while Otto may have it and hasn't said what came of it", () => {
		const all = two();
		expect(all.unconfirmed).toBe(false);
		all.begin();
		all.failed("not_sent", "Otto can't be reached");
		expect(all.unconfirmed).toBe(false);
		all.begin();
		all.failed("unconfirmed", WHY);
		expect([all.unconfirmed, all.keptText]).toEqual([true, "Not confirmed: dismissing 2 items"]);
		all.begin();
		expect(all.keptText).toBe("Dismissing 2 items…");
		expect(all.unconfirmed).toBe(false);
		all.settled([]);
		expect(all.unconfirmed).toBe(false);
	});

	it("sums up what each came to", () => {
		const results = (...all: Parameters<typeof dismissedText>[0][number]["result"][]) =>
			dismissedText(all.map((result, i) => ({ needsYou: String(i), result })));
		expect(results("dismissed", "already_answered")).toBe(
			"Dismissed 1 Needs you. Nothing was answered or run. 1 was already answered, and left as answered.",
		);
		expect(results("already_answered", "already_answered", "already_dismissed", "not_found")).toBe(
			"Nothing was dismissed now. 2 were already answered, and left as answered. 1 was already dismissed. Otto doesn't know 1 of them.",
		);
	});
});
