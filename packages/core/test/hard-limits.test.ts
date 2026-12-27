// The hard limits' path rules, on the laptops a bridge runs on.
import { describe, expect, it } from "vitest";
import type { FactoryReads } from "../src/factory.ts";
import { brokenLimit, type Touches } from "../src/hard-limits.ts";

const LIVE = "geut-otto-7-ab6b5d15";
const factory: FactoryReads = {
	read: async () => ({
		ok: true,
		data: {
			tickets: [],
			more: false,
			agents: [{ ticket: LIVE, stage: "work", task: null, model: "faux", startedAt: null }],
		},
	}),
};
const limit = (touches: Touches, project: string) => brokenLimit(touches, project, factory);

describe("a file's path", () => {
	it.each([
		["C:\\proj", "C:.factory\\db\\state.sqlite"],
		["C:\\proj", "c:.factory/db/state.sqlite"],
		["C:\\proj", "C:src\\..\\.factory\\db\\state.sqlite"],
		["C:\\proj\\.factory", "C:db\\state.sqlite"],
		["C:\\proj", "D:\\other\\.factory\\db\\state.sqlite"],
		["C:\\proj", ".factory.\\db \\state.sqlite"],
		["C:\\proj", "file:///C:/proj/.factory/db/state.sqlite"],
		["/proj", ".factory/db/a\\..\\..\\x"],
	])("in %s, %s is in the state database", async (project, path) => {
		expect(await limit({ path }, project)).toContain("the factory's state database");
	});

	it.each([
		["C:\\proj", "D:state.sqlite"],
		["C:\\proj", "d:..\\a.ts"],
		["C:\\proj", "D:"],
		["\\\\host\\share\\proj", "C:a.ts"],
	])("in %s, %s is refused: only the laptop knows that drive's working directory", async (project, path) => {
		expect(await limit({ path }, project)).toContain("relative to its drive's working directory");
		expect(await limit({ command: `tool "--out=${path}"` }, project)).toContain("its drive's working directory");
	});

	it("relative to its drive is in a live run's worktree", async () => {
		const path = `C:.factory\\worktrees\\${LIVE}\\a.ts`;
		expect(await limit({ path }, "C:\\proj")).toContain("the worktree of a live run");
	});

	it.each([
		["C:\\proj", "C:src\\a.ts"],
		["C:\\proj", "D:\\other\\a.ts"],
		["\\\\host\\share\\proj", "src\\a.ts"],
		["C:\\proj\\.factory", "C:\\db\\a.ts"],
		// Elsewhere than on Windows a colon and a backslash are characters of a name.
		["/proj", "C:.factory/db/a.ts"],
	])("in %s, %s breaks no limit", async (project, path) => {
		expect(await limit({ path }, project)).toBeUndefined();
	});
});

describe("a command", () => {
	it.each([
		'rm ".factory/some dir/../db/state.sqlite"',
		"rm '.factory/some dir/../db/state.sqlite'",
		"rm .factory/some\\ dir/../db/state.sqlite",
		'rm .factory/"some dir"/../db/state.sqlite',
		'tool --out=".factory/some dir/../db/state.sqlite"',
		"sh -c 'rm \".factory/some dir/../db/state.sqlite\"'",
		'echo x>".factory/a;b/../db/state.sqlite"',
		// Quoting that never ends is still read.
		"echo don't; rm .factory/db/state.sqlite",
	])("%s names the state database", async (command) => {
		expect(await limit({ command }, "/proj")).toContain("the factory's state database");
	});

	it.each([
		'type "D:\\other\\.factory\\tickets\\x.md"',
		"type 'D:\\other\\.factory\\tickets\\x.md'",
		'type "D:\\some dir\\.factory\\tickets\\x.md"',
		'tool "--out=D:\\other\\x.md"',
		"sh -c 'type \"D:\\some dir\\x.md\"'",
		'type "D:/other/x.md"',
		'type "\\\\host\\share\\x.md"',
	])("%s breaks no limit on a Windows laptop: the path is a full one", async (command) => {
		expect(await limit({ command }, "C:\\proj")).toBeUndefined();
	});

	it.each([
		'type "D:\\other\\.factory\\db\\state.sqlite"',
		'type "D:\\some dir\\.factory\\db\\state.sqlite"',
		"sh -c 'type \"D:\\some dir\\.factory\\db\\state.sqlite\"'",
		"sh -c 'rm .factory/some\\ dir/../db/state.sqlite'",
	])("%s names the state database on a Windows laptop", async (command) => {
		expect(await limit({ command }, "C:\\proj")).toContain("the factory's state database");
	});

	it("is refused on a Windows laptop for a drive-relative path inside a quoted command", async () => {
		expect(await limit({ command: "sh -c 'rm D:a.txt'" }, "C:\\proj")).toContain("its drive's working directory");
	});

	it("names a live run's worktree through a quoted path with spaces", async () => {
		const command = `cd ".factory/some dir/../worktrees/${LIVE}" && git reset --hard`;
		expect(await limit({ command }, "/proj")).toContain("the worktree of a live run");
	});

	it.each(['cat ".factory/some dir/../tickets/x.md"', "", "''", '"', "echo \\"])(
		"%j breaks no limit",
		async (command) => {
			expect(await limit({ command }, "/proj")).toBeUndefined();
		},
	);
});
