import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeLink } from "../src/link.ts";
import { Otto } from "../src/otto.ts";
import { encode, type OttoMessage, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

let otto: Otto | undefined;
afterEach(async () => {
	await otto?.close();
	otto = undefined;
});

async function newLink(options: Parameters<typeof echoModels>[0] = {}) {
	otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model: ECHO_MODEL,
		wakeHost: async () => {},
	});
	const sent: OttoMessage[] = [];
	return { link: new BridgeLink(otto, (message) => sent.push(message)), sent };
}

const s1 = toSayId("s1");

describe("BridgeLink", () => {
	it("welcomes a bridge that speaks its protocol", async () => {
		const { link, sent } = await newLink();
		await link.receive(encode({ type: "hello", protocol: 1 }));
		await link.receive(encode({ type: "hello", protocol: 2 }));
		expect(sent).toEqual([
			{ type: "welcome", protocol: 1 },
			{ type: "refused", reason: "protocol 2; Otto speaks 1" },
		]);
	});

	it("refuses what isn't a bridge message", async () => {
		const { link, sent } = await newLink();
		await link.receive("{nope");
		expect(sent).toEqual([{ type: "refused", reason: "not a bridge message" }]);
	});

	it("answers a say later, once even when it comes twice", async () => {
		const calls = { count: 0 };
		const { link, sent } = await newLink({ calls });
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }));
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }));
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toEqual({ type: "answer", sayId: s1, text: 'heard "hi" (line 1)' });
		expect(calls.count).toBe(1);

		// Sent again after a drop: the same answer, without asking the model again.
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }));
		await vi.waitFor(() => expect(sent).toHaveLength(2));
		expect(sent[1]).toEqual(sent[0]);
		expect(calls.count).toBe(1);
	});
});
