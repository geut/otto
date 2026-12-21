import { describe, expect, it } from "vitest";
import {
	encode,
	PROTOCOL_VERSION,
	parseBridgeMessage,
	parseOttoMessage,
	READ_NAMES,
	toSayId,
} from "../src/protocol.ts";

describe("protocol", () => {
	it("reads the bridge's messages", () => {
		expect(parseBridgeMessage(encode({ type: "say", sayId: toSayId("s1"), text: "hi" }))).toEqual({
			type: "say",
			sayId: "s1",
			text: "hi",
		});
		expect(parseBridgeMessage(new TextEncoder().encode('{"type":"hello","protocol":4}').buffer)).toEqual({
			type: "hello",
			protocol: 4,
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

	it("carries the bridge's factory reach, a boolean and nothing else", () => {
		expect(parseBridgeMessage('{"type":"factory_reach","reachable":false}')).toEqual({
			type: "factory_reach",
			reachable: false,
		});
		expect(parseBridgeMessage('{"type":"factory_reach","reachable":true}')).toEqual({
			type: "factory_reach",
			reachable: true,
		});
		expect(parseBridgeMessage('{"type":"factory_reach"}')).toBeUndefined();
		expect(parseBridgeMessage('{"type":"factory_reach","reachable":"yes"}')).toBeUndefined();
		expect(parseBridgeMessage('{"type":"factory_reach","reachable":true,"detail":"x"}')).toBeUndefined();
		// Otto never sends it.
		expect(parseOttoMessage('{"type":"factory_reach","reachable":true}')).toBeUndefined();
	});

	it("reads Otto's messages", () => {
		expect(parseOttoMessage('{"type":"unanswered","sayId":"s1","reason":"model_error"}')).toEqual({
			type: "unanswered",
			sayId: "s1",
			reason: "model_error",
		});
		expect(parseOttoMessage('{"type":"say","sayId":"s1","text":"hi"}')).toBeUndefined();
	});

	it("carries Otto's reads and the bridge's results", () => {
		expect(PROTOCOL_VERSION).toBe(4);
		expect(READ_NAMES).toEqual(["status", "ticket", "stats"]);
		expect(parseOttoMessage('{"type":"read","requestId":"r1","read":"status","params":{}}')).toEqual({
			type: "read",
			requestId: "r1",
			read: "status",
			params: {},
		});
		// A name or parameters the bridge won't take still parse: the bridge refuses them with a result for the request.
		expect(parseOttoMessage('{"type":"read","requestId":"r1","read":"nope"}')).toMatchObject({ read: "nope" });
		expect(parseOttoMessage('{"type":"read","requestId":"r1","read":"status","params":["x"]}')).toMatchObject({
			params: ["x"],
		});
		expect(parseOttoMessage('{"type":"read","requestId":"","read":"status"}')).toBeUndefined();
		expect(parseOttoMessage('{"type":"read","requestId":"r1"}')).toBeUndefined();
		for (const failure of [
			{ kind: "factory_error", type: "not_found", status: 404 },
			{ kind: "factory_unreachable" },
			{ kind: "bridge_unreachable", detail: "down" },
			{ kind: "refused", reason: "no token" },
		]) {
			const message = { type: "read_result", requestId: "r1", result: { ok: false, failure } };
			expect(parseBridgeMessage(JSON.stringify(message))).toEqual(message);
		}
		const data = { type: "read_result", requestId: "r1", result: { ok: true, data: { tickets: [] } } };
		expect(parseBridgeMessage(JSON.stringify(data))).toEqual(data);
		expect(
			parseBridgeMessage('{"type":"read_result","requestId":"r1","result":{"ok":false,"failure":{"kind":"oops"}}}'),
		).toBeUndefined();
		expect(
			parseBridgeMessage(
				'{"type":"read_result","requestId":"r1","result":{"ok":false,"failure":{"kind":"factory_error","type":"x"}}}',
			),
		).toBeUndefined();
	});

	it("carries judgment events and Otto's acknowledgment by revision", () => {
		const data = {
			ticket: {
				key: "geut-otto-8-3e8e6d10",
				title: "Judgment events",
				stage: "work",
				status: "failed",
				statusReason: null,
				needsUser: true,
				progress: { done: 0, total: 3, current: null },
				updatedAt: "2026-12-18T10:00:00.000Z",
			},
			attention: [],
			runs: [],
			moreRuns: false,
			newerRuns: false,
		};
		const judgment = {
			type: "judgment",
			revision: 7,
			ticket: "geut-otto-8-3e8e6d10",
			kind: "failure",
			data,
			readAt: 1,
		};
		expect(parseBridgeMessage(JSON.stringify(judgment))).toEqual(judgment);
		for (const bad of [
			{ ...judgment, kind: "gossip" },
			{ ...judgment, revision: -1 },
			{ ...judgment, ticket: "" },
			{ ...judgment, identity: "abc" },
			{ ...judgment, readAt: undefined },
			{ ...judgment, data: { ...data, ticket: { ...data.ticket, sessionFile: "/home/owner/x.jsonl" } } },
		]) {
			expect(parseBridgeMessage(JSON.stringify(bad))).toBeUndefined();
		}
		expect(parseOttoMessage('{"type":"judged","revision":7}')).toEqual({ type: "judged", revision: 7 });
		expect(parseOttoMessage('{"type":"judged"}')).toBeUndefined();
		expect(parseBridgeMessage('{"type":"judged","revision":7}')).toBeUndefined();
	});

	it("makes a say ID only from a string that can be one", () => {
		expect(toSayId("s1")).toBe("s1");
		expect(() => toSayId("")).toThrow(/1 to 128/);
		expect(() => toSayId("x".repeat(129))).toThrow(/1 to 128/);
	});
});
