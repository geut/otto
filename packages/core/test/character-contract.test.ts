import { createHost, type Host, memoryLinkPair, remote, str } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bandOf, DIALS, dialText } from "../src/character.ts";
import { Character, type CharacterChange } from "../src/character-contract.ts";
import { Conversation, OttoHost, type OttoPrincipal } from "../src/conversation.ts";
import { Otto, type OttoOptions } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

/** `Character` as a client built before version 2 has it. */
const CharacterV1 = remote("otto.character", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: { name: str() },
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** An Otto serving its contracts, and a way to link to it as someone. */
async function openOtto(options: Partial<OttoOptions> = {}) {
	const requests: TranscriptContext[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({ requests }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		...options,
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: () => {} });
	cleanup.push(() => server.close(context));
	const link = async (kind: "owner" | "bridge") => {
		const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], context);
		cleanup.push(() => client.close(context));
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		return client;
	};
	const hold = async (kind: "owner" | "bridge") => {
		const character = await (await link(kind)).get(Character, {}, context);
		cleanup.push(async () => character.release());
		return character;
	};
	let says = 0;
	const say = async (text: string) => {
		const outcome = await otto.say({ sayId: toSayId(`s${++says}`), text });
		if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
		return outcome.text;
	};
	return { otto, link, hold, say, requests };
}

const DEFAULTS = { name: "Otto", description: "", humor: 50, honesty: 50, initiative: 50 };

describe("Character over Chord", () => {
	it('says "Otto" until the owner names it, then follows each rename live, and no other change', async () => {
		const { hold, say } = await openOtto();
		const character = await hold("owner");
		expect(character.name.value).toBe("Otto");

		await say("/character name Ada");
		await vi.waitFor(() => expect(character.name.value).toBe("Ada"));
		await say("/character humor 90");
		await say("/character name Grace Hopper");
		await vi.waitFor(() => expect(character.name.value).toBe("Grace Hopper"));
	});

	it("reads the owner every setting, as `/character` last set it", async () => {
		const { hold, say } = await openOtto();
		const character = await hold("owner");
		expect((await character.settings({}, context)).settings).toEqual(DEFAULTS);
		await say("/character name Ada");
		await say("/character description Dry.");
		await say("/character humor 90");
		await say("/character honesty 0");
		await say("/character initiative 20");
		expect((await character.settings({}, context)).settings).toEqual({
			name: "Ada",
			description: "Dry.",
			humor: 90,
			honesty: 0,
			initiative: 20,
		});
	});

	it("explains each Dial's bands: every value from 0 to 100 in one, each in its own words", async () => {
		const { hold } = await openOtto();
		const { bands } = await (await hold("owner")).settings({}, context);
		for (const dial of DIALS) {
			for (let value = 0; value <= 100; value++) {
				const covering = bands[dial].flatMap(({ from, to }, i) => (from <= value && value <= to ? [i] : []));
				expect(covering, `${dial} ${value}`).toEqual([bandOf(value)]);
			}
			expect(new Set(bands[dial].map(({ text }) => text)).size).toBe(5);
			for (const { text } of bands[dial]) expect(text).not.toBe("");
		}
	});

	it("changes only the settings an update carries, for `/character` and every holder of the name", async () => {
		const { hold, say } = await openOtto();
		const owner = await hold("owner");
		const bridge = await hold("bridge");
		// Set after a form was opened: an update of other settings leaves it.
		await say("/character honesty 70");
		expect(await owner.update({ name: " Ada ", humor: 0 }, context)).toEqual({
			result: "saved",
			settings: { ...DEFAULTS, name: "Ada", humor: 0, honesty: 70 },
		});
		await vi.waitFor(() => expect([owner.name.value, bridge.name.value]).toEqual(["Ada", "Ada"]));
		await owner.update({ description: "Dry.\nBrief." }, context);
		expect(await say("/character")).toBe(
			[
				"Name: Ada",
				"Description: Dry.\nBrief.",
				"Humor: 0 (band 0–19)",
				"Honesty: 70 (band 60–79)",
				"Initiative: 50 (band 40–59)",
			].join("\n"),
		);
		// An empty description is none.
		expect(await owner.update({ description: "" }, context)).toMatchObject({ settings: { description: "" } });
		expect(await say("/character")).toContain("Description: none");
	});

	it("takes the longest name and description, counted as the owner sees them, and each Dial's ends", async () => {
		const owner = await (await openOtto()).hold("owner");
		const change = {
			name: "🦦".repeat(32),
			description: "é".repeat(500),
			humor: 0,
			honesty: 100,
			initiative: 100,
		};
		expect(await owner.update(change, context)).toEqual({ result: "saved", settings: change });
	});

	it.each<[string, CharacterChange, string, RegExp]>([
		["a name over 32 characters", { name: "a".repeat(33) }, "name", /at most 32 characters: this one has 33/],
		["a name with a line break", { name: "Ada\nLovelace" }, "name", /one line/],
		["a name that ends in a line break", { name: "Ada\n" }, "name", /one line/],
		["a name with a control character", { name: "Ada\u001b" }, "name", /no control characters/],
		["an empty name", { name: "  " }, "name", /can't be empty/],
		["a description over 500", { description: "a".repeat(501) }, "description", /at most 500 .* has 501/],
		["a Dial below 0", { humor: -1 }, "humor", /whole number from 0 to 100/],
		["a Dial over 100", { honesty: 101 }, "honesty", /whole number from 0 to 100/],
		["a fractional Dial", { initiative: 1.5 }, "initiative", /whole number from 0 to 100/],
	])("refuses %s, naming the setting, and changes nothing", async (_what, bad, field, why) => {
		const owner = await (await openOtto()).hold("owner");
		// Beside good changes of every other setting.
		const good = { name: "Ada", description: "Dry.", humor: 1, honesty: 2, initiative: 3 };
		expect(await owner.update({ ...good, ...bad }, context)).toEqual({
			result: "invalid",
			problems: [{ field, problem: expect.stringMatching(why) }],
		});
		expect((await owner.settings({}, context)).settings).toEqual(DEFAULTS);
		expect(owner.name.value).toBe("Otto");
	});

	it("names every setting it refuses", async () => {
		const owner = await (await openOtto()).hold("owner");
		const outcome = await owner.update({ name: "", humor: 101, honesty: 10, initiative: -5 }, context);
		expect(outcome.result === "invalid" && outcome.problems.map(({ field }) => field)).toEqual([
			"name",
			"humor",
			"initiative",
		]);
	});

	it("refuses the bridge's token the settings and an update; it still gets the name", async () => {
		const { hold, say } = await openOtto();
		const bridge = await hold("bridge");
		await expect(bridge.settings({}, context)).rejects.toMatchObject({ code: "forbidden" });
		await expect(bridge.update({ name: "Eve" }, context)).rejects.toMatchObject({ code: "forbidden" });
		// Refused as such, not told what is wrong with it.
		await expect(bridge.update({ humor: 101 }, context)).rejects.toMatchObject({ code: "forbidden" });
		expect(await say("/character")).toContain("Name: Otto\n");
		await say("/character name Ada");
		await vi.waitFor(() => expect(bridge.name.value).toBe("Ada"));
	});

	it("tells the model an update in its next request, with no line in the Conversation, past the daily budget too", async () => {
		const { otto, link, hold, say, requests } = await openOtto({ dailyBudgetTokens: 1 });
		const owner = await hold("owner");
		const conversation = await (await link("owner")).get(Conversation, {}, context);
		cleanup.push(async () => conversation.release());
		await say("hello");
		expect(await otto.mayWorkUnprompted()).toBe(false);
		await vi.waitFor(() => expect(conversation.answering.value).toBe(false));
		const lines = conversation.entries.value;

		const change = { name: "Ada", description: "Dry.", humor: 90 };
		expect(await owner.update(change, context)).toMatchObject({ result: "saved" });
		await vi.waitFor(() => expect(owner.name.value).toBe("Ada"));
		expect(conversation.entries.value).toEqual(lines);
		expect(requests).toHaveLength(1);

		await say("hello again");
		expect(requests).toHaveLength(2);
		const { character } = getCurrentSystemMessage(requests[1]?.messages ?? [])?.sections ?? {};
		expect(character).toContain('in their words: "Dry."');
		expect(character).toContain(dialText("humor", 90));
		expect(character).not.toContain(dialText("humor", 50));
	});

	it.each(["owner", "bridge"] as const)("still gives a version 1 client (%s) the name, live", async (kind) => {
		const { link, hold } = await openOtto();
		const older = await (await link(kind)).get(CharacterV1, {}, context);
		cleanup.push(async () => older.release());
		expect(older.name.value).toBe("Otto");
		await (await hold("owner")).update({ name: "Ada" }, context);
		await vi.waitFor(() => expect(older.name.value).toBe("Ada"));
	});
});
