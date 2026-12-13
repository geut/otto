import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Wake } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const open: Otto[] = [];
afterEach(async () => {
	for (const otto of open.splice(0)) await otto.close();
});

async function openOtto(options: Partial<Parameters<typeof Otto.open>[0]> = {}) {
	const wakes: Wake[] = [];
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(),
		model: ECHO_MODEL,
		wakeHost: async (wake) => void wakes.push(wake),
		...options,
	});
	open.push(otto);
	return { otto, wakes };
}

describe("Otto", () => {
	it("answers a line", async () => {
		const { otto } = await openOtto();
		expect(await otto.say({ sayId: toSayId("s1"), text: "hello" })).toEqual({
			kind: "answer",
			text: 'heard "hello" (line 1)',
		});
	});

	it("arms the host before it works, and lets it sleep after", async () => {
		const { otto, wakes } = await openOtto();
		wakes.length = 0;
		await otto.say({ sayId: toSayId("s1"), text: "hello" });
		expect(wakes[0]?.active).toBe(true);
		expect(otto.wake()).toEqual({ active: false });
	});

	it("says each sayId once", async () => {
		const calls = { count: 0 };
		const { otto } = await openOtto({ models: echoModels({ calls }) });
		const first = await otto.say({ sayId: toSayId("s1"), text: "hello" });
		expect(await otto.say({ sayId: toSayId("s1"), text: "hello" })).toEqual(first);
		expect(calls.count).toBe(1);
		expect(await otto.say({ sayId: toSayId("s2"), text: "again" })).toEqual({
			kind: "answer",
			text: 'heard "again" (line 2)',
		});
	});

	it("carries the Conversation on after a restart", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "otto-core-")), "otto.sqlite");
		const first = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
		});
		await first.say({ sayId: toSayId("s1"), text: "one" });
		await first.close();

		const { otto } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		expect(await otto.say({ sayId: toSayId("s2"), text: "two" })).toEqual({
			kind: "answer",
			text: 'heard "two" (line 2)',
		});
		// The line said before the restart is still answered, not said again.
		expect(await otto.say({ sayId: toSayId("s1"), text: "one" })).toEqual({
			kind: "answer",
			text: 'heard "one" (line 1)',
		});
	});

	it("moves to a newly configured model", async () => {
		// Closing Otto closes its storage: reopen the same file, as a restarted host does.
		const file = join(mkdtempSync(join(tmpdir(), "otto-core-")), "otto.sqlite");
		const first = await Otto.open({
			storage: await openNodeSqliteStorage(file),
			models: echoModels(),
			model: { provider: "faux", modelId: "gone" },
			wakeHost: async () => {},
		});
		expect(await first.say({ sayId: toSayId("s1"), text: "hello" })).toMatchObject({
			kind: "unanswered",
			reason: "no_model",
		});
		await first.close();

		const { otto } = await openOtto({ storage: await openNodeSqliteStorage(file) });
		expect(await otto.say({ sayId: toSayId("s2"), text: "hello" })).toMatchObject({ kind: "answer" });
	});
});
