import { compile } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import {
	ActivityData,
	encode,
	envFrame,
	PROTOCOL_VERSION,
	parseBridgeMessage,
	parseEnvFrame,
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

	it("carries parked calls: Otto's run, ack and cancel, and the bridge's result", () => {
		const run = {
			type: "run",
			requestId: "q1",
			action: "factory_reply",
			params: { ticket: "a", answer: "b" },
			deadline: 1,
		};
		expect(parseOttoMessage(JSON.stringify(run))).toEqual(run);
		// An action the bridge lacks still parses: the bridge refuses it with a result for the request.
		expect(parseOttoMessage(JSON.stringify({ ...run, action: "nope" }))).toMatchObject({ action: "nope" });
		expect(parseOttoMessage(JSON.stringify({ ...run, deadline: "soon" }))).toBeUndefined();
		expect(parseOttoMessage('{"type":"ack","requestId":"q1","outcome":"unknown_request"}')).toEqual({
			type: "ack",
			requestId: "q1",
			outcome: "unknown_request",
		});
		expect(parseOttoMessage('{"type":"ack","requestId":"q1","outcome":"maybe"}')).toBeUndefined();
		expect(parseOttoMessage('{"type":"cancel","requestId":"q1"}')).toEqual({ type: "cancel", requestId: "q1" });
		// Never the other way.
		expect(parseBridgeMessage(JSON.stringify(run))).toBeUndefined();

		const accepted = { ok: true, data: { message: "Replied.", revision: 3, ticket: "k" } };
		const output = { ok: true, data: { exitCode: 2, output: "boom" } };
		const interrupted = { ok: false, failure: { kind: "interrupted" } };
		const factory = { ok: false, failure: { kind: "factory_error", type: "not_waiting_for_reply", status: 409 } };
		for (const result of [accepted, output, interrupted, factory]) {
			expect(parseBridgeMessage(JSON.stringify({ type: "result", requestId: "q1", result }))).toEqual({
				type: "result",
				requestId: "q1",
				result,
			});
		}
		for (const result of [
			{ ok: true, data: { anything: 1 } },
			{ ok: false, failure: { kind: "bridge_unreachable" } },
			{ ok: true, data: { exitCode: 0, output: "x", extra: 1 } },
		]) {
			expect(parseBridgeMessage(JSON.stringify({ type: "result", requestId: "q1", result }))).toBeUndefined();
		}
		expect(parseOttoMessage(JSON.stringify({ type: "result", requestId: "q1", result: accepted }))).toBeUndefined();
	});

	it("reads Otto's messages", () => {
		expect(parseOttoMessage('{"type":"unanswered","sayId":"s1","reason":"model_error"}')).toEqual({
			type: "unanswered",
			sayId: "s1",
			reason: "model_error",
		});
		expect(parseOttoMessage('{"type":"say","sayId":"s1","text":"hi"}')).toBeUndefined();
	});

	it("carries a laptop session's bytes headed by its token, and nothing without one", () => {
		const token = "0123456789abcdef".repeat(2);
		const bytes = new Uint8Array([0, 255, 10]);
		expect(parseEnvFrame(envFrame(token, bytes).buffer)).toEqual({ token, bytes });
		expect(parseEnvFrame(envFrame(token, new Uint8Array()).buffer)).toEqual({ token, bytes: new Uint8Array() });
		expect(parseEnvFrame(new TextEncoder().encode(token.slice(1)).buffer)).toBeUndefined();
		expect(parseEnvFrame(new TextEncoder().encode(`--${token}`).buffer)).toBeUndefined();
		// The bridge passes the token to its daemon as an argument: no other shape opens a session.
		expect(parseOttoMessage(encode({ type: "env_open", token }))).toEqual({ type: "env_open", token });
		expect(parseOttoMessage('{"type":"env_open","token":"--help"}')).toBeUndefined();
	});

	it("carries Otto's reads and the bridge's results", () => {
		expect(PROTOCOL_VERSION).toBe(7);
		expect(READ_NAMES).toEqual(["status", "ticket", "stats", "activity"]);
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

	it("takes the activity read's data, and nothing malformed or beyond it", () => {
		const { check } = compile(ActivityData);
		const ticket = {
			key: "geut-otto-8-3e8e6d10",
			displayRef: "geut/otto#8",
			title: "Judgment events",
			stage: "done",
			status: "complete",
			statusReason: null,
			needsUser: false,
			updatedAt: "2026-12-18T10:00:00.000Z",
			finishedAt: "2026-12-18T10:00:00.000Z",
			pullRequest: "merged",
		};
		const stats = {
			started: 2,
			handedOff: 1,
			mergeRate: null,
			costUsd: 1.5,
			neededAPerson: 1,
			outcomes: { merged: 1, abandoned: 0, cancelled: 0, open: 1, unknown: 0 },
			interventions: { questions: 1, replies: 1, limitPauses: 0, stops: 0, manualRetries: 0, manualCompletes: 0 },
			medianMs: { lead: 1.5, factory: 2, waiting: null, handoffToMerge: null },
		};
		const data = { tickets: [ticket], more: false, stats };
		expect(check(data)).toBe(true);
		const { displayRef: _ref, ...unnamed } = ticket;
		expect(check({ ...data, tickets: [{ ...unnamed, finishedAt: null, pullRequest: null }] })).toBe(true);
		const { outcomes: _outcomes, ...totals } = stats;
		for (const bad of [
			{ tickets: [ticket], stats },
			{ ...data, stats: totals },
			{ ...data, stats: { ...stats, medianMs: { ...stats.medianMs, lead: "1.5" } } },
			{ ...data, tickets: [{ ...ticket, pullRequest: "draft" }] },
			{ ...data, tickets: [{ ...ticket, updatedAt: undefined }] },
			{ ...data, tickets: [{ ...ticket, sessionFile: "/home/owner/x.jsonl" }] },
		]) {
			expect(check(bad)).toBe(false);
		}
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
			identity: "0".repeat(64),
			data,
			readAt: 1,
		};
		expect(parseBridgeMessage(JSON.stringify(judgment))).toEqual(judgment);
		const linked = { ...judgment, issue: "https://github.com/geut/otto/issues/8", pullRequest: "https://x.test/9" };
		expect(parseBridgeMessage(JSON.stringify(linked))).toEqual(linked);
		for (const bad of [
			{ ...judgment, kind: "gossip" },
			{ ...judgment, revision: -1 },
			{ ...judgment, ticket: "" },
			{ ...judgment, identity: "abc" },
			{ ...judgment, issue: "http://github.com/geut/otto/issues/8" },
			{ ...judgment, identity: undefined },
			{ ...judgment, readAt: undefined },
			{ ...judgment, data: { ...data, ticket: { ...data.ticket, sessionFile: "/home/owner/x.jsonl" } } },
		]) {
			expect(parseBridgeMessage(JSON.stringify(bad))).toBeUndefined();
		}
		expect(parseOttoMessage('{"type":"judged","revision":7}')).toEqual({ type: "judged", revision: 7 });
		expect(parseOttoMessage('{"type":"judged"}')).toBeUndefined();
		expect(parseBridgeMessage('{"type":"judged","revision":7}')).toBeUndefined();
	});

	it("carries a Factory view, whose links are only https: URLs", () => {
		const ticket = {
			key: "geut-otto-8-3e8e6d10",
			title: "Judgment events",
			stage: "work",
			status: "waiting_for_user",
			statusReason: null,
			needsUser: true,
			progress: { done: 0, total: 3, current: null },
			updatedAt: "2026-12-18T10:00:00.000Z",
			issue: "https://github.com/geut/otto/issues/8",
			waiting: { kind: "question", identity: "0".repeat(64), question: "USD or tokens?" },
		};
		const view = (fields: object) =>
			JSON.stringify({ type: "view", view: { readAt: 1, tickets: [{ ...ticket, ...fields }], agents: [] } });
		for (const good of [
			{},
			{ waiting: null },
			{ waiting: "unknown" },
			{ pullRequest: "https://github.com/geut/otto/pull/9" },
		]) {
			expect(parseBridgeMessage(view(good))).toEqual(JSON.parse(view(good)));
		}
		for (const bad of [
			{ issue: "http://github.com/geut/otto/issues/8" },
			{ pullRequest: "/home/owner/x.json" },
			{ waiting: undefined },
			{ waiting: { ...ticket.waiting, identity: "geut-otto-8-3e8e6d10 question attention:a1" } },
			{ sessionFile: "/home/owner/x.jsonl" },
		]) {
			expect(parseBridgeMessage(view(bad))).toBeUndefined();
		}
		expect(parseBridgeMessage('{"type":"view_failed"}')).toEqual({ type: "view_failed" });
		expect(parseBridgeMessage('{"type":"view_failed","why":"/home/owner"}')).toBeUndefined();
		// Protocol 6's message is gone.
		expect(
			parseBridgeMessage(JSON.stringify({ type: "status", data: { tickets: [], more: false, agents: [] } })),
		).toBeUndefined();
	});

	it("makes a say ID only from a string that can be one", () => {
		expect(toSayId("s1")).toBe("s1");
		expect(() => toSayId("")).toThrow(/1 to 128/);
		expect(() => toSayId("x".repeat(129))).toThrow(/1 to 128/);
	});
});
