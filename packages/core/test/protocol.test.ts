import { describe, expect, it } from "vitest";
import { encode, parseBridgeMessage, parseOttoMessage } from "../src/protocol.ts";

describe("protocol", () => {
	it("reads the bridge's messages", () => {
		expect(parseBridgeMessage(encode({ type: "say", sayId: "s1", text: "hi" }))).toEqual({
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
});
