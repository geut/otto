import { createHost, type Host, memoryLinkPair, type Reference } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { Conversation, type OttoPrincipal } from "../src/conversation.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** Otto serving its Conversation, and a Chord client linked to it that holds the Conversation. */
async function linked(options: { tokensPerSecond?: number } = {}) {
	const errors: unknown[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model: ECHO_MODEL,
		wakeHost: async () => {},
	});
	cleanup.push(() => otto.close());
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
	return { otto, conversation, errors };
}

async function until<T>(read: () => T, check: (value: T) => boolean, ms = 5_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = read();
		if (check(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const texts = (conversation: Reference<typeof Conversation>) =>
	conversation.entries.value.map((line) => `${line.who}: ${line.text}`);

describe("Otto's Conversation over Chord", () => {
	it("shows lines said through `say`, with Otto's answers", async () => {
		const { otto, conversation } = await linked();
		await otto.say({ sayId: toSayId("s1"), text: "hello" });
		expect(
			await until(
				() => texts(conversation),
				(lines) => lines.length === 2,
			),
		).toEqual(["owner: hello", 'otto: heard "hello" (line 1)']);
		expect(conversation.answering.value).toBe(false);
		expect(conversation.answer.value).toBe("");
	});

	it("answers a line said over Chord, in the Conversation `say` continues", async () => {
		const { otto, conversation } = await linked();
		await otto.say({ sayId: toSayId("s1"), text: "one" });
		await conversation.say({ text: "two" }, context);
		await until(
			() => texts(conversation),
			(lines) => lines.includes('otto: heard "two" (line 2)'),
		);
		expect(await otto.say({ sayId: toSayId("s3"), text: "three" })).toEqual({
			kind: "answer",
			text: 'heard "three" (line 3)',
		});
	});

	it("shows the answer growing while Otto writes it", async () => {
		const { conversation } = await linked({ tokensPerSecond: 20 });
		const seen = new Set<string>();
		const watch = await conversation.answer.watch(context);
		watch.start(async (call) => {
			if (call.kind === "value" && call.value) seen.add(call.value);
		});
		cleanup.push(async () => void (await watch.stop()));
		await conversation.say({ text: "a longer line, so the answer takes a while" }, context);
		await until(
			() => conversation.answering.value,
			(answering) => answering,
		);
		const full = 'heard "a longer line, so the answer takes a while" (line 1)';
		await until(
			() => texts(conversation),
			(lines) => lines.includes(`otto: ${full}`),
		);
		// At least two successively longer proper prefixes arrived before the finished answer.
		const partials = [...seen].filter((text) => text !== full);
		expect(partials.length).toBeGreaterThanOrEqual(2);
		for (const [i, partial] of partials.entries()) {
			expect(full.startsWith(partial)).toBe(true);
			if (i > 0) expect(partial.length).toBeGreaterThan(partials[i - 1]?.length ?? 0);
		}
		expect(conversation.answering.value).toBe(false);
		expect(conversation.answer.value).toBe("");
	});
});
