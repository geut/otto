import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bandOf, characterCommand, DIALS, dialText, unpromptedText } from "../src/character.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { type JudgmentEvent, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const open: Otto[] = [];
afterEach(async () => {
	for (const otto of open.splice(0)) await otto.close();
});

async function openOtto(options: Partial<OttoOptions> = {}) {
	const requests: TranscriptContext[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({ requests }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		...options,
	});
	open.push(otto);
	let says = 0;
	const say = async (text: string, sayId = `s${++says}`) => {
		const outcome = await otto.say({ sayId: toSayId(sayId), text });
		if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
		return outcome.text;
	};
	/** Say a line, and return the prompt sections in effect in the model request it makes. */
	const sections = async () => {
		const before = requests.length;
		await say("hello");
		expect(requests).toHaveLength(before + 1);
		const { otto = "", character = "" } = getCurrentSystemMessage(requests.at(-1)?.messages ?? [])?.sections ?? {};
		return { otto: otto ?? "", character: character ?? "" };
	};
	return { otto, say, sections, requests };
}

const KEY = "geut-otto-9-0badc0de";
const question = (revision: number): JudgmentEvent => ({
	revision,
	ticket: KEY,
	kind: "question",
	identity: revision.toString(16).padStart(64, "0"),
	data: {
		ticket: {
			key: KEY,
			displayRef: "geut/otto#9",
			title: "A daily token budget",
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 1, total: 3, current: "02/03 Stop at the budget" },
			updatedAt: "2026-12-18T09:30:00.000Z",
		},
		attention: [{ kind: "agent_question", status: "open", question: "USD or tokens?" }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
	readAt: Date.now(),
});

const DEFAULT_REPLY = [
	"Name: Otto",
	"Description: none",
	"Humor: 50 (band 40–59)",
	"Honesty: 50 (band 40–59)",
	"Initiative: 50 (band 40–59)",
].join("\n");

const BANDS = [
	[0, 19],
	[20, 39],
	[40, 59],
	[60, 79],
	[80, 100],
] as const;
/** A value in each band. */
const EACH_BAND = [10, 30, 50, 70, 90];

describe("a Dial's bands", () => {
	it("are 0–19, 20–39, 40–59, 60–79 and 80–100", () => {
		expect(BANDS.map(([low, high]) => [bandOf(low), bandOf(high)])).toEqual([
			[0, 0],
			[1, 1],
			[2, 2],
			[3, 3],
			[4, 4],
		]);
	});

	it.each([
		...DIALS.map((dial) => [dial, (value: number) => dialText(dial, value)] as const),
		["initiative on unprompted work", unpromptedText] as const,
	])("give %s one text per band, a different one in each", (_name, textOf) => {
		const texts = BANDS.map(([low, high]) => {
			const values = Array.from({ length: high - low + 1 }, (_, i) => textOf(low + i));
			expect(new Set(values).size).toBe(1);
			return values[0];
		});
		expect(new Set(texts).size).toBe(5);
	});

	it.each([60, 79, 80, 100])("tell Otto at initiative %i to recommend a factory action, not to take it", (value) => {
		expect(unpromptedText(value)).toMatch(/recommend [^.]*any factory reply, retry or start/i);
		expect(unpromptedText(value)).toContain("theirs to decide");
		// What it may do on its own is outside the factory.
		expect(unpromptedText(value)).toMatch(/step outside the factory/);
		expect(dialText("initiative", value)).toMatch(/Recommend a factory reply, retry or start [^.]*: don't take it\./);
	});
});

describe("/character", () => {
	it("reads its own lines only", () => {
		expect(characterCommand(" /character ")).toEqual({ kind: "show" });
		expect(characterCommand("/characters")).toBeUndefined();
		expect(characterCommand("set /character humor 3")).toBeUndefined();
	});

	it("shows the name, the description, and each Dial's value and band, without the model", async () => {
		const { say, requests } = await openOtto();
		expect(await say("/character")).toBe(DEFAULT_REPLY);
		await say("/character name Ada");
		await say("/character description Dry, like a ship's engineer.");
		await say("/character humor 90");
		await say("/character honesty 0");
		await say("/character initiative 20");
		expect(await say("/character")).toBe(
			[
				"Name: Ada",
				"Description: Dry, like a ship's engineer.",
				"Humor: 90 (band 80–100)",
				"Honesty: 0 (band 0–19)",
				"Initiative: 20 (band 20–39)",
			].join("\n"),
		);
		expect(requests).toHaveLength(0);
	});

	it("takes any whole number from 0 to 100 for each Dial", async () => {
		for (const dial of DIALS) {
			for (let value = 0; value <= 100; value++) {
				expect(characterCommand(`/character ${dial} ${value}`)).toEqual({ kind: "dial", dial, value });
			}
		}
	});

	it("answers anything else with its usage, and changes nothing", async () => {
		const { say, requests } = await openOtto();
		const lines = [
			...DIALS.flatMap((dial) => ["", " -1", " 101", " 1.5", " 50%", " high", " 1e1", " 5 5"].map((v) => dial + v)),
			"charm 50",
			"50",
			"name",
			"name  ",
			"name Ada\nLovelace",
			"name \nAda",
			"name\nAda",
			"name \r\n Ada",
			"name\u2028Ada",
			"name Ada\tLovelace",
			"name Ada\u2028Lovelace",
			`name ${"a".repeat(33)}`,
			"description",
			`description ${"a".repeat(501)}`,
		];
		for (const line of lines) {
			const reply = await say(`/character ${line}`);
			expect(reply, line).toContain("Usage: /character shows");
			expect(reply, line).toMatch(/Nothing changed\.$/);
		}
		expect(await say("/character")).toBe(DEFAULT_REPLY);
		expect(requests).toHaveLength(0);
	});

	it("takes a name of 32 characters and a description of 500, counted as the owner sees them", async () => {
		const { say } = await openOtto();
		const name = "🦦".repeat(32);
		const description = "é".repeat(500);
		await say(`/character name  ${name} `);
		await say(`/character description ${description}`);
		expect(await say("/character")).toContain(`Name: ${name}\nDescription: ${description}\n`);
	});

	it("takes tabs and spaces before a name, and says what is wrong with one it refuses", async () => {
		const { say } = await openOtto();
		expect(characterCommand("/character name \t Ada\t\n")).toEqual({ kind: "name", name: "Ada" });
		expect(await say("/character name Ada\tLovelace")).toMatch(
			/^A name is one line, with no control characters\. Usage: /,
		);
		expect(await say(`/character name ${"a".repeat(33)}`)).toMatch(
			/^A name is at most 32 characters: this one has 33\. Usage: /,
		);
		expect(await say(`/character description ${"a".repeat(501)}`)).toMatch(
			/^A description is at most 500 characters: this one has 501\. Usage: /,
		);
		expect(await say("/character humor 101")).toMatch(/^Usage: /);
	});

	it("is answered past the daily budget, and once per say", async () => {
		const { otto, say, requests } = await openOtto({ dailyBudgetTokens: 1 });
		await say("hello");
		expect(await otto.mayWorkUnprompted()).toBe(false);
		const reply = await say("/character humor 90", "resent");
		expect(reply).toBe("Dial set. Humor: 90 (band 80–100)");
		await say("/character humor 10");
		expect(await say("/character humor 90", "resent")).toBe(reply);
		expect(await say("/character")).toContain("Humor: 10 (band 0–19)");
		expect(requests).toHaveLength(1);
	});
});

describe("the model is told Otto's Character", () => {
	it("by default: it is Otto, with every Dial's middle text and no description", async () => {
		const { sections } = await openOtto();
		const { otto, character } = await sections();
		expect(otto).toContain("You are Otto, your owner's always-on co-pilot");
		for (const dial of DIALS) expect(character).toContain(dialText(dial, 50));
		expect(character).not.toContain("description");
		expect(character).not.toContain("renamed");
		// Neutral for ordinary replies: each middle text says to stay as it is, and only a judgment event gets a suggestion.
		expect(dialText("humor", 50)).toBe(
			"Humor: moderate. Keep your natural tone: neither look for jokes nor avoid them.",
		);
		expect(dialText("honesty", 50)).toBe(
			"Honesty: moderate. Keep your natural candor: neither soften what you say nor sharpen it.",
		);
		expect(dialText("initiative", 50)).toBe(
			"Initiative: moderate. Keep your natural readiness to suggest or act: neither hold back nor push further.",
		);
		expect(character).toContain(
			"When you are given a judgment event from the factory: Tell the owner: say in a sentence or two what happened, and " +
				"suggest what the owner could do next. You may read more with your factory tools.",
		);
	});

	it("with the owner's description, as their words, until it is cleared", async () => {
		const { say, sections } = await openOtto();
		await sections();
		await say('/character description Calm.\nSay "aye" for yes.');
		expect((await sections()).character).toContain(
			'Your owner\'s description of you, in their words: "Calm.\\nSay \\"aye\\" for yes."',
		);
		expect(await say("/character description off")).toBe("Description cleared.");
		expect((await sections()).character).not.toContain("aye");
	});

	it("by its new name from the next request on", async () => {
		const { say, sections } = await openOtto();
		await sections();
		await say("/character name Ada");
		const { otto, character } = await sections();
		expect(otto).toContain("You are Ada, your owner's always-on co-pilot");
		expect(otto).not.toContain("Otto");
		expect(character).toContain("Your owner renamed you");
	});

	it.each(DIALS)("with the new band's text of %s, not the old one, in the very next request", async (dial) => {
		const { say, sections } = await openOtto();
		await sections();
		for (const value of [...EACH_BAND, 50]) {
			await say(`/character ${dial} ${value}`);
			const { character } = await sections();
			const carried = EACH_BAND.filter((other) => character.includes(dialText(dial, other)));
			expect(carried).toEqual([value]);
		}
	});

	/** The initiative values, one per band, whose judgment event text is anywhere in effect in a judgment event's request. */
	const goingAsFarAs = (request: TranscriptContext | undefined) => {
		const input = JSON.stringify(request?.messages.findLast((message) => message.role === "user")?.content);
		expect(input).toContain("A judgment event from the factory on ticket geut/otto#9: question.");
		const told = `${getCurrentSystemMessage(request?.messages ?? [])?.sections?.character} ${input}`;
		return EACH_BAND.filter((value) => told.includes(unpromptedText(value)));
	};

	it("and how far to go on a judgment event, by initiative's band", async () => {
		const { otto, say, requests } = await openOtto();
		for (const [i, value] of EACH_BAND.entries()) {
			await say(`/character initiative ${value}`);
			await otto.judge(question(i + 1));
			await vi.waitFor(() => expect(requests).toHaveLength(i + 1));
			expect(goingAsFarAs(requests[i])).toEqual([value]);
		}
	});

	it("and how far to go on a judgment event that waited while initiative was lowered: only the new band's text", async () => {
		const requests: TranscriptContext[] = [];
		const { otto, say } = await openOtto({ models: echoModels({ requests, slowMs: 300 }) });
		await say("/character initiative 90");
		const slow = say("slow, please");
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await otto.judge(question(1));
		await say("/character initiative 10");
		// Still the owner's turn: the event waits behind it.
		expect(requests).toHaveLength(1);
		await slow;
		await vi.waitFor(() => expect(requests).toHaveLength(2));
		expect(goingAsFarAs(requests[1])).toEqual([10]);
		const { character } = getCurrentSystemMessage(requests[1]?.messages ?? [])?.sections ?? {};
		expect(character).toContain(dialText("initiative", 10));
		expect(character).not.toContain(dialText("initiative", 90));
	});
});
