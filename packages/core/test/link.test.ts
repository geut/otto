import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeLink, type BridgePeer } from "../src/link.ts";
import { Otto } from "../src/otto.ts";
import { encode, type OttoMessage, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

let otto: Otto | undefined;
afterEach(async () => {
	vi.useRealTimers();
	await otto?.close();
	otto = undefined;
});

/** A bridge connection as a host keeps it: its welcome, what it said of the factory, and whether it was closed. */
function peer(welcomed = false) {
	const closed: Array<[number, string]> = [];
	const reports: boolean[] = [];
	const state = { welcomed };
	const value: BridgePeer & { closed: typeof closed; reports: typeof reports } = {
		get welcomed() {
			return state.welcomed;
		},
		welcome: () => {
			state.welcomed = true;
		},
		reportFactory: (reachable) => void reports.push(reachable),
		reportProject: () => {},
		close: (code, reason) => void closed.push([code, reason]),
		closed,
		reports,
	};
	return value;
}

async function newLink(
	options: Parameters<typeof echoModels>[0] = {},
	link: { linked?: () => boolean; readTimeoutMs?: number } = {},
) {
	otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model: ECHO_MODEL,
		wakeHost: async () => {},
	});
	const sent: OttoMessage[] = [];
	return {
		link: new BridgeLink(otto, (message) => sent.push(message), {
			linked: link.linked ?? (() => true),
			...(link.readTimeoutMs === undefined ? {} : { readTimeoutMs: link.readTimeoutMs }),
		}),
		sent,
	};
}

const s1 = toSayId("s1");
const STATUS = { tickets: [], more: false, agents: [] };

describe("BridgeLink", () => {
	it("refuses and closes a protocol-5 bridge", async () => {
		const { link, sent } = await newLink();
		const old = peer();
		await link.receive(encode({ type: "hello", protocol: 5 }), old);
		expect(old.welcomed).toBe(false);
		expect(old.closed).toEqual([[4003, "protocol mismatch"]]);
		expect(sent).toEqual([{ type: "refused", reason: "protocol 5; Otto speaks 7" }]);
	});

	it("acks a result no parked call waits on as unknown_request", async () => {
		const { link, sent } = await newLink();
		const result = { ok: true as const, data: { exitCode: 0, output: "" } };
		await link.receive(encode({ type: "result", requestId: "nobody", result }), peer(true));
		expect(sent).toEqual([{ type: "ack", requestId: "nobody", outcome: "unknown_request" }]);
		// Not before a welcome.
		await link.receive(encode({ type: "result", requestId: "nobody", result }), peer());
		expect(sent.at(-1)).toEqual({ type: "refused", reason: "not welcomed: say hello first" });
	});

	it("welcomes a bridge that speaks its protocol, and refuses a protocol-3 bridge", async () => {
		const { link, sent } = await newLink();
		const current = peer();
		await link.receive(encode({ type: "hello", protocol: 7 }), current);
		expect(current.welcomed).toBe(true);
		const old = peer();
		await link.receive(encode({ type: "hello", protocol: 3 }), old);
		expect(old.welcomed).toBe(false);
		expect(sent).toEqual([
			{ type: "welcome", protocol: 7 },
			{ type: "refused", reason: "protocol 3; Otto speaks 7" },
		]);
	});

	it("closes a protocol-3 bridge's socket on its hello, so a say it sends next is never submitted", async () => {
		const calls = { count: 0 };
		const { link, sent } = await newLink({ calls });
		const old = peer();
		// As the host does: a socket closed for its protocol has nothing more delivered.
		const deliver = async (raw: string) => {
			if (old.closed.length === 0) await link.receive(raw, old);
		};
		await deliver(encode({ type: "hello", protocol: 3 }));
		await deliver(encode({ type: "say", sayId: s1, text: "from v2" }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(old.closed).toEqual([[4003, "protocol mismatch"]]);
		expect(sent).toEqual([{ type: "refused", reason: "protocol 3; Otto speaks 7" }]);
		expect(calls.count).toBe(0);
	});

	it("keeps what a welcomed bridge says of the factory with its peer, and answers nothing", async () => {
		const { link, sent } = await newLink();
		const bridge = peer(true);
		await link.receive(encode({ type: "factory_reach", reachable: true }), bridge);
		await link.receive(encode({ type: "factory_reach", reachable: false }), bridge);
		expect(bridge.reports).toEqual([true, false]);
		expect(sent).toEqual([]);
	});

	it("takes no factory reach from a bridge it hasn't welcomed", async () => {
		const { link, sent } = await newLink();
		const early = peer();
		await link.receive(encode({ type: "factory_reach", reachable: true }), early);
		expect(early.reports).toEqual([]);
		expect(sent).toEqual([{ type: "refused", reason: "not welcomed: say hello first" }]);
	});

	it("admits says only from a welcomed peer", async () => {
		const calls = { count: 0 };
		const { link, sent } = await newLink({ calls });
		await link.receive(encode({ type: "say", sayId: s1, text: "too early" }), peer());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sent).toEqual([{ type: "refused", reason: "not welcomed: say hello first" }]);
		expect(calls.count).toBe(0);
	});

	it("refuses what isn't a bridge message", async () => {
		const { link, sent } = await newLink();
		await link.receive("{nope", peer(true));
		expect(sent).toEqual([{ type: "refused", reason: "not a bridge message" }]);
	});

	it("answers a say later, once even when it comes twice", async () => {
		const calls = { count: 0 };
		const { link, sent } = await newLink({ calls });
		const bridge = peer(true);
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }), bridge);
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }), bridge);
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toEqual({ type: "answer", sayId: s1, text: 'heard "hi" (line 1)' });
		expect(calls.count).toBe(1);

		// Sent again after a drop: the same answer, without asking the model again.
		await link.receive(encode({ type: "say", sayId: s1, text: "hi" }), bridge);
		await vi.waitFor(() => expect(sent).toHaveLength(2));
		expect(sent[1]).toEqual(sent[0]);
		expect(calls.count).toBe(1);
	});

	describe("the read port", () => {
		it("sends a read and settles on its result", async () => {
			const { link, sent } = await newLink();
			const reading = link.read("status");
			const read = sent.at(-1);
			expect(read).toMatchObject({ type: "read", read: "status" });
			expect(read).not.toHaveProperty("params");
			const requestId = (read as { requestId: string }).requestId;
			await link.receive(encode({ type: "read_result", requestId, result: { ok: true, data: STATUS } }), peer(true));
			expect(await reading).toEqual({ ok: true, data: STATUS });
		});

		it("settles on a result that comes on a newer socket than the read went out on", async () => {
			const { link, sent } = await newLink();
			const reading = link.read("status");
			const { requestId } = sent.at(-1) as { requestId: string };
			// The first socket dropped; the bridge linked again and its result comes on the new one.
			const newer = peer();
			await link.receive(encode({ type: "hello", protocol: 7 }), newer);
			const failure = { kind: "factory_unreachable" as const };
			await link.receive(encode({ type: "read_result", requestId, result: { ok: false, failure } }), newer);
			expect(await reading).toEqual({ ok: false, failure });
		});

		it("takes no result from a peer it never welcomed", async () => {
			const { link, sent } = await newLink({}, { readTimeoutMs: 100 });
			const reading = link.read("status");
			const { requestId } = sent.at(-1) as { requestId: string };
			await link.receive(encode({ type: "read_result", requestId, result: { ok: true, data: STATUS } }), peer());
			expect(await reading).toEqual({
				ok: false,
				failure: { kind: "bridge_unreachable", detail: "the bridge didn't answer in time" },
			});
		});

		it("times out in seconds as bridge_unreachable, and drops a late result", async () => {
			vi.useFakeTimers();
			const { link, sent } = await newLink();
			const reading = link.read("status");
			const { requestId } = sent.at(-1) as { requestId: string };
			await vi.advanceTimersByTimeAsync(7_999);
			let settled = false;
			void reading.then(() => (settled = true));
			await Promise.resolve();
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await reading).toEqual({
				ok: false,
				failure: { kind: "bridge_unreachable", detail: "the bridge didn't answer in time" },
			});
			vi.useRealTimers();
			// Too late: nothing waits on it, and nothing is sent back.
			const before = sent.length;
			await link.receive(encode({ type: "read_result", requestId, result: { ok: true, data: STATUS } }), peer(true));
			expect(sent).toHaveLength(before);
		});

		it("fails at once with no welcomed bridge connected, sending nothing", async () => {
			const { link, sent } = await newLink({}, { linked: () => false });
			const started = Date.now();
			expect(await link.read("status")).toEqual({
				ok: false,
				failure: { kind: "bridge_unreachable", detail: "no bridge is linked" },
			});
			expect(Date.now() - started).toBeLessThan(100);
			expect(sent).toEqual([]);
		});

		it("asks the host each time whether a bridge is connected", async () => {
			let linked = false;
			const { link, sent } = await newLink({}, { linked: () => linked, readTimeoutMs: 50 });
			expect((await link.read("status")).ok).toBe(false);
			expect(sent).toEqual([]);
			linked = true;
			const reading = link.read("status");
			expect(sent).toHaveLength(1);
			const { requestId } = sent[0] as { requestId: string };
			await link.receive(encode({ type: "read_result", requestId, result: { ok: true, data: STATUS } }), peer(true));
			expect(await reading).toEqual({ ok: true, data: STATUS });
		});
	});
});
