import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, memoryLinkPair, type Reference } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OttoPrincipal } from "../src/conversation.ts";
import type { FactoryReads } from "../src/factory.ts";
import { FactoryReach } from "../src/factory-reach.ts";
import { BridgeLink, type BridgePeer } from "../src/link.ts";
import { Otto } from "../src/otto.ts";
import { encode, type ReadResult, type StatusData, type TicketData } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";
import { viewOf } from "./views.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** Otto serving its host, and a Chord client linked to it that holds `FactoryReach`. */
async function holding(options: { factory?: FactoryReads; storage?: Storage } = {}) {
	const errors: unknown[] = [];
	const otto = await Otto.open({
		storage: options.storage ?? new MemoryStorage(),
		models: echoModels({ toolCalls: [{ line: /running/, tool: "factory_status" }] }),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		...(options.factory === undefined ? {} : { factory: options.factory }),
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
	const reach = await client.get(FactoryReach, {}, context);
	cleanup.push(async () => reach.release());
	return { otto, reach, errors };
}

const state = (reach: Reference<typeof FactoryReach>) => ({
	reachable: reach.reachable.value,
	snapshotAt: reach.snapshotAt.value,
});

const STATUS: StatusData = { tickets: [], more: false, agents: [] };
const TICKET: TicketData = {
	ticket: {
		key: "geut-otto-9-0badc0de",
		displayRef: "geut/otto#9",
		title: "Show the factory on a dashboard",
		stage: "work",
		status: "waiting_for_user",
		statusReason: null,
		needsUser: true,
		progress: { done: 1, total: 3, current: null },
		updatedAt: "2026-12-13T09:30:00.000Z",
	},
	attention: [],
	runs: [],
	moreRuns: false,
	newerRuns: false,
};

describe("FactoryReach over Chord", () => {
	it("says the factory can't be reached, and there is no Snapshot yet, before anything is known", async () => {
		const { reach } = await holding();
		expect(state(reach)).toEqual({ reachable: false, snapshotAt: null });
	});

	it("follows whether the factory can be reached as the host says it, live", async () => {
		const { otto, reach } = await holding();
		otto.setFactoryReachable(true);
		await vi.waitFor(() => expect(reach.reachable.value).toBe(true));
		otto.setFactoryReachable(false);
		await vi.waitFor(() => expect(reach.reachable.value).toBe(false));
	});

	it("says when the Snapshot's newest part was taken, live as the Snapshot is refreshed", async () => {
		const { otto, reach } = await holding();
		await otto.refreshView(viewOf(STATUS));
		await vi.waitFor(() => expect(reach.snapshotAt.value).not.toBeNull());
		const first = reach.snapshotAt.value as number;
		// A judgment event's ticket, read earlier than the status: the status stays the newest part.
		await otto.judge({
			revision: 1,
			ticket: TICKET.ticket.key,
			kind: "question",
			identity: "0".repeat(64),
			data: TICKET,
			readAt: first - 60_000,
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reach.snapshotAt.value).toBe(first);
		// A ticket read after the status: it is the newest part now (Otto keeps no read later than its own clock).
		await new Promise((resolve) => setTimeout(resolve, 20));
		const later = Date.now();
		await otto.judge({
			revision: 2,
			ticket: TICKET.ticket.key,
			kind: "question",
			identity: "0".repeat(64),
			data: TICKET,
			readAt: later,
		});
		await vi.waitFor(() => expect(reach.snapshotAt.value).toBe(later));
		await new Promise((resolve) => setTimeout(resolve, 20));
		const before = Date.now();
		await otto.refreshView(viewOf(STATUS));
		await vi.waitFor(() => expect(reach.snapshotAt.value).toBeGreaterThanOrEqual(before));
	});

	it("takes the Snapshot's time from a read Otto made, and keeps it across a restart", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-core-")), "otto.sqlite");
		const ok: FactoryReads = { read: async (): Promise<ReadResult> => ({ ok: true, data: STATUS }) };
		const first = await holding({ factory: ok, storage: await openNodeSqliteStorage(file) });
		const before = Date.now();
		await first.otto.say({ sayId: "s1" as never, text: "what's running?" });
		await vi.waitFor(() => expect(first.reach.snapshotAt.value).not.toBeNull());
		const at = first.reach.snapshotAt.value as number;
		expect(at).toBeGreaterThanOrEqual(before);
		for (const close of cleanup.splice(0).reverse()) await close();
		const again = await holding({ storage: await openNodeSqliteStorage(file) });
		expect(state(again.reach)).toEqual({ reachable: false, snapshotAt: at });
	});

	it("serves no timer: nothing wakes the host while only the contract is held", async () => {
		const wakes: unknown[] = [];
		const otto = await Otto.open({
			storage: new MemoryStorage(),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async (wake) => void wakes.push(wake),
		});
		cleanup.push(() => otto.close());
		const server = await otto.serveConversation({ onError: () => {} });
		cleanup.push(() => server.close(context));
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], context);
		cleanup.push(() => client.close(context));
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind: "owner" } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		const opened = wakes.length;
		const reach = await client.get(FactoryReach, {}, context);
		cleanup.push(async () => reach.release());
		otto.setFactoryReachable(true);
		await otto.refreshView(viewOf(STATUS));
		await vi.waitFor(() => expect(state(reach)).toMatchObject({ reachable: true }));
		expect(wakes.slice(opened)).toEqual([]);
		expect(otto.wake()).toMatchObject({ active: false });
	});

	it("follows a bridge's reports through BridgeLink, as a host keeps them with its socket", async () => {
		const { otto, reach } = await holding();
		// The host's part, in small: one bridge socket, its welcome and its last report beside it.
		const socket = { welcomed: false, reachable: undefined as boolean | undefined, open: true };
		const tell = () => otto.setFactoryReachable(socket.open && socket.welcomed && socket.reachable === true);
		const peer: BridgePeer = {
			get welcomed() {
				return socket.welcomed;
			},
			welcome: () => {
				socket.welcomed = true;
				tell();
			},
			reportFactory: (reachable) => {
				socket.reachable = reachable;
				tell();
			},
			reportProject: () => {},
			close: () => {
				socket.open = false;
				tell();
			},
		};
		const link = new BridgeLink(otto, () => {}, { linked: () => socket.open && socket.welcomed });
		await link.receive(encode({ type: "hello", protocol: 7 }), peer);
		expect(reach.reachable.value).toBe(false);
		await link.receive(encode({ type: "factory_reach", reachable: true }), peer);
		await vi.waitFor(() => expect(reach.reachable.value).toBe(true));
		await link.receive(encode({ type: "factory_reach", reachable: false }), peer);
		await vi.waitFor(() => expect(reach.reachable.value).toBe(false));
		await link.receive(encode({ type: "factory_reach", reachable: true }), peer);
		await vi.waitFor(() => expect(reach.reachable.value).toBe(true));
		peer.close(1000, "gone");
		await vi.waitFor(() => expect(reach.reachable.value).toBe(false));
	});
});
