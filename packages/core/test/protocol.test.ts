import { describe, expect, it } from "vitest";
import { encode, parseBridgeMessage, parseOttoMessage, toSayId } from "../src/protocol.ts";

describe("protocol", () => {
	it("reads the bridge's messages", () => {
		expect(parseBridgeMessage(encode({ type: "say", sayId: toSayId("s1"), text: "hi" }))).toEqual({
			type: "say",
			sayId: "s1",
			text: "hi",
		});
		expect(parseBridgeMessage(new TextEncoder().encode('{"type":"hello","protocol":1}').buffer)).toEqual({
			type: "hello",
			protocol: 1,
		});
	});

	it.each([
		"not json",
		"ping",
		'{"type":"say","sayId":"s1"}',
		'{"type":"say","sayId":"","text":"hi"}',
		'{"type":"say","sayId":"s1","text":"hi","extra":1}',
		'{"type":"answer","sayId":"s1","text":"hi"}',
	])("refuses %s from the bridge", (raw) => {
		expect(parseBridgeMessage(raw)).toBeUndefined();
	});

	it("reads Otto's messages", () => {
		expect(parseOttoMessage('{"type":"unanswered","sayId":"s1","reason":"model_error"}')).toEqual({
			type: "unanswered",
			sayId: "s1",
			reason: "model_error",
		});
		expect(parseOttoMessage('{"type":"say","sayId":"s1","text":"hi"}')).toBeUndefined();
	});

	it("makes a say ID only from a string that can be one", () => {
		expect(toSayId("s1")).toBe("s1");
		expect(() => toSayId("")).toThrow(/1 to 128/);
		expect(() => toSayId("x".repeat(129))).toThrow(/1 to 128/);
	});
});
