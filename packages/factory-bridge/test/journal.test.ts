import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Journal } from "../src/journal.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "otto-journal-")), "nested", "journal.json");

describe("Journal", () => {
	it("keeps says across bridge restarts, oldest first", () => {
		const path = file();
		const journal = new Journal(path);
		journal.add({ sayId: "b", text: "second", at: 2 });
		journal.add({ sayId: "a", text: "first", at: 1 });
		journal.remove("b");
		journal.remove("missing");
		expect(new Journal(path).pending()).toEqual([{ sayId: "a", text: "first", at: 1 }]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("starts empty without a file", () => {
		expect(new Journal(file()).pending()).toEqual([]);
	});

	it("refuses a damaged file instead of losing it", () => {
		const path = file();
		new Journal(path).add({ sayId: "a", text: "x", at: 1 });
		const damaged = readFileSync(path, "utf8").slice(0, 10);
		writeFileSync(path, damaged);
		expect(() => new Journal(path)).toThrow(/can't be read/);
	});
});
