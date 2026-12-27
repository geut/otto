// Routine events: the bridge sends the factory's status, and Otto writes it into the Snapshot with no model run, no
// Conversation line and no heartbeat.
import { createHost, type Host, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Wake } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, type OttoPrincipal } from "../src/conversation.ts";
import type { FactoryReads } from "../src/factory.ts";
import { BridgeLink, type BridgePeer } from "../src/link.ts";
import { Otto } from "../src/otto.ts";
import { encode, type OttoMessage, parseBridgeMessage, type StatusData, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
	vi.useRealTimers();
});

const statusWith = (title: string): StatusData => ({
	tickets: [
		{
			key: "geut-otto-7-ab6b5d15",
			displayRef: "geut/otto#7",
			title,
			stage: "work",
			status: "active",
			statusReason: null,
			needsUser: false,
			progress: { done: 3, total: 5, current: null },
			updatedAt: "2026-12-13T11:00:00.000Z",
		},
	],
	more: false,
	agents: [],
});

const welcomed = (): BridgePeer => ({
	welcomed: true,
	welcome: () => {},
	close: () => {},
	reportFactory: () => {},
	reportProject: () => {},
});
/** The factory can't be reached: every read answers from the Snapshot. */
const down: FactoryReads = {
	read: async () => ({ ok: false, failure: { kind: "factory_unreachable", detail: "down" } }),
};

async function open() {
	const wakes: Wake[] = [];
	const calls = { count: 0 };
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels({ calls, toolCalls: [{ line: /running/, tool: "factory_status" }] }),
		model: ECHO_MODEL,
		wakeHost: async (wake) => void wakes.push(wake),
		factory: down,
	});
	cleanup.push(() => otto.close());
	const sent: OttoMessage[] = [];
	const link = new BridgeLink(otto, (message) => sent.push(message), { linked: () => true });
	const server = await otto.serveConversation({ onError: () => {} });
	cleanup.push(() => server.close(context));
	const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: () => {} });
	await client.load([], context);
	cleanup.push(() => client.close(context));
	const [near, far] = memoryLinkPair();
	server.accept(far, { principal: { kind: "owner" } }, context);
	client.connect(near, { principal: { kind: "otto" } }, context);
	const conversation = await client.get(Conversation, {}, context);
	cleanup.push(() => conversation.release());
	return { otto, link, sent, wakes, calls, conversation };
}

describe("a routine Snapshot update", () => {
	it("is a bridge message of protocol 4 carrying the status projection, and nothing else", () => {
		expect(parseBridgeMessage(encode({ type: "status", data: statusWith("x") }))).toEqual({
			type: "status",
			data: statusWith("x"),
		});
		expect(parseBridgeMessage(JSON.stringify({ type: "status", data: { tickets: "all" } }))).toBeUndefined();
	});

	it("updates the Snapshot's status with Otto's clock: no Conversation line, no model call, no heartbeat", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.parse("2026-12-18T10:00:00.000Z");
		vi.setSystemTime(start);
		const { otto, link, sent, wakes, calls, conversation } = await open();
		const wakesBefore = wakes.length;

		await link.receive(encode({ type: "status", data: statusWith("First") }), welcomed());
		vi.setSystemTime(start + 10 * 60_000);
		await link.receive(encode({ type: "status", data: statusWith("Second") }), welcomed());
		await new Promise((resolve) => setTimeout(resolve, 100));

		// Nothing is answered, nothing runs, and the host's heartbeat isn't armed.
		expect(sent).toEqual([]);
		expect(calls.count).toBe(0);
		expect(conversation.entries.value).toEqual([]);
		expect(wakes.slice(wakesBefore).some((wake) => wake.active)).toBe(false);
		expect(otto.wake().active).toBe(false);

		// An answer from the Snapshot shows the newer status, and its time.
		vi.setSystemTime(start + 12 * 60_000);
		const outcome = await otto.say({ sayId: toSayId("s1"), text: "what's running?" });
		expect(outcome.kind).toBe("answer");
		const text = outcome.kind === "answer" ? outcome.text : "";
		expect(text).toContain("the factory's status as of 10:10 UTC (2 minutes ago)");
		expect(text).toContain('"Second"');
		expect(text).not.toContain('"First"');
	});

	it("is refused from a bridge Otto hasn't welcomed, and changes nothing", async () => {
		const { otto, link, sent } = await open();
		await link.receive(encode({ type: "status", data: statusWith("Sneaky") }), {
			welcomed: false,
			welcome: () => {},
			close: () => {},
			reportFactory: () => {},
			reportProject: () => {},
		});
		expect(sent).toEqual([{ type: "refused", reason: "not welcomed: say hello first" }]);
		const outcome = await otto.say({ sayId: toSayId("s1"), text: "what's running?" });
		expect(outcome.kind === "answer" ? outcome.text : "").toContain("There is no Snapshot of the factory yet");
	});
});
