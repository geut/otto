import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toSayId } from "@otto/core/protocol";
import { describe, expect, it } from "vitest";
import { ACKED_RETENTION_MS, Journal, UNACKED_RETENTION_MS } from "../src/journal.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "otto-journal-")), "nested", "journal.json");

describe("Journal", () => {
	it("keeps says across bridge restarts, oldest first", () => {
		const path = file();
		const journal = new Journal(path);
		journal.add({ sayId: toSayId("b"), text: "second", at: 2 });
		journal.add({ sayId: toSayId("a"), text: "first", at: 1 });
		journal.remove(toSayId("b"));
		journal.remove(toSayId("missing"));
		expect(new Journal(path).pending()).toEqual([{ sayId: toSayId("a"), text: "first", at: 1 }]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("starts empty without a file", () => {
		expect(new Journal(file()).pending()).toEqual([]);
	});

	it("refuses a damaged file instead of losing it", () => {
		const path = file();
		new Journal(path).add({ sayId: toSayId("a"), text: "x", at: 1 });
		const damaged = readFileSync(path, "utf8").slice(0, 10);
		writeFileSync(path, damaged);
		expect(() => new Journal(path)).toThrow(/can't be read/);
	});

	it("refuses a say Otto couldn't take, instead of sending it again forever", () => {
		const path = file();
		new Journal(path).add({ sayId: toSayId("a"), text: "x", at: 1 });
		writeFileSync(path, JSON.stringify({ says: { a: { sayId: "a", at: 1 } } }));
		expect(() => new Journal(path)).toThrow(/can't be read: \/says\/a/);
	});
});

describe("Journal runs", () => {
	const run = (requestId: string, action = "factory_reply") => ({
		requestId,
		action,
		params: { ticket: "geut-otto-9-0badc0de", answer: "yes" },
		deadline: 10_000,
	});
	const accepted = { ok: true as const, data: { message: "ok", revision: 3, ticket: "geut-otto-9-0badc0de" } };

	it("keeps runs beside says, and their results, across restarts", () => {
		const path = file();
		const journal = new Journal(path, { now: () => 1_000 });
		journal.add({ sayId: toSayId("s"), text: "hi", at: 1 });
		journal.begin(run("r1"));
		journal.finish("r1", accepted);
		const again = new Journal(path, { now: () => 2_000 });
		expect(again.pending()).toHaveLength(1);
		expect(again.run("r1")).toMatchObject({ status: "done", result: accepted, action: "factory_reply" });
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("loads a journal that has only says", () => {
		const path = file();
		new Journal(path).add({ sayId: toSayId("a"), text: "x", at: 1 });
		writeFileSync(path, JSON.stringify({ says: { a: { sayId: "a", text: "x", at: 1 } } }));
		const journal = new Journal(path);
		expect(journal.pending()).toHaveLength(1);
		expect(journal.run("anything")).toBeUndefined();
		expect(journal.running()).toEqual([]);
	});

	it("refuses a damaged run whole", () => {
		const path = file();
		new Journal(path).begin(run("r1"));
		const text = JSON.parse(readFileSync(path, "utf8"));
		text.runs.r1.status = "half";
		writeFileSync(path, JSON.stringify(text));
		expect(() => new Journal(path)).toThrow(/can't be read: \/runs\/r1/);
		text.runs.r1.status = "running";
		text.runs.r1.requestId = "other";
		writeFileSync(path, JSON.stringify(text));
		expect(() => new Journal(path)).toThrow(/can't be read/);
	});

	it("turns a command left running by a restart into an interrupted result, and keeps a factory action running", () => {
		const path = file();
		const journal = new Journal(path, { now: () => 1_000 });
		journal.begin(run("cmd", "command"));
		journal.begin(run("act"));
		const restarted = new Journal(path, { now: () => 2_000 });
		expect(restarted.run("cmd")).toMatchObject({
			status: "done",
			result: { ok: false, failure: { kind: "interrupted" } },
		});
		expect(restarted.running().map((entry) => entry.requestId)).toEqual(["act"]);
		// Written at once: a second restart finds the same.
		expect(new Journal(path, { now: () => 3_000 }).run("cmd")?.status).toBe("done");
	});

	it("forgets a done run once acknowledged and past its retention, so the file stays small", () => {
		const path = file();
		let now = 20_000;
		const journal = new Journal(path, { now: () => now });
		journal.begin(run("acked"));
		journal.finish("acked", accepted);
		journal.ack("acked");
		journal.begin(run("unacked"));
		journal.finish("unacked", accepted);
		now += ACKED_RETENTION_MS + 1;
		journal.begin(run("new"));
		journal.finish("new", accepted);
		expect(journal.run("acked")).toBeUndefined();
		expect(journal.run("unacked")?.status).toBe("done");
		now += UNACKED_RETENTION_MS + 1;
		expect(new Journal(path, { now: () => now }).run("unacked")).toBeUndefined();
		expect(JSON.parse(readFileSync(path, "utf8")).runs).toEqual({});
	});

	it("keeps an acknowledged run until well past its deadline, so a resend never runs it again", () => {
		const path = file();
		let now = 1_000;
		const farDeadline = 1_000 + 3 * ACKED_RETENTION_MS;
		const journal = new Journal(path, { now: () => now });
		journal.begin({ ...run("far"), deadline: farDeadline });
		journal.finish("far", accepted);
		journal.ack("far");
		now += 2 * ACKED_RETENTION_MS;
		expect(new Journal(path, { now: () => now }).run("far")?.status).toBe("done");
		now = farDeadline + ACKED_RETENTION_MS + 1;
		expect(new Journal(path, { now: () => now }).run("far")).toBeUndefined();
	});
});
