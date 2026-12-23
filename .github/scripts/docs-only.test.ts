// Runs the CI decision as the e2e job does: on a clone of a pull request's merge commit.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./docs-only.sh", import.meta.url));
const SKIP = "docs-only=true\n";
const RUN = "docs-only=false\n";

// In a list of changes, "path" adds or edits a file, "-path" deletes it, and "old => new" renames it.
const BASE = [
	"README.md",
	"GLOSSARY.md",
	"docs/adr/0001.md",
	"docs/guide.md",
	"docs/logo.svg",
	"packages/core/src/a.ts",
];

let dir: string;
let repo: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "docs-only-"));
	repo = join(dir, "repo");
	mkdirSync(repo);
	git(repo, "init", "--quiet", "--initial-branch=main");
	for (const path of BASE) write(path, `${path}\n`.repeat(20));
	commit("base");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
	const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
	execFileSync("git", [...identity, ...args], { cwd, stdio: "pipe" });
}

function commit(message: string): void {
	git(repo, "add", "--all");
	git(repo, "commit", "--quiet", "--allow-empty", "--message", message);
}

function write(path: string, text: string): void {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), text);
}

function apply(changes: string[]): void {
	for (const change of changes) {
		const [from = "", to] = change.split(" => ");
		if (to !== undefined) {
			mkdirSync(dirname(join(repo, to)), { recursive: true });
			renameSync(join(repo, from), join(repo, to));
		} else if (change.startsWith("-")) rmSync(join(repo, change.slice(1)));
		else write(change, "changed\n");
		commit(change);
	}
}

/** Merges a pull request with these changes into a `main` that moved on, and checks the merge out as CI does. */
function checkOut(changes: string[], { onMain = [] as string[], depth = 0 } = {}): string {
	git(repo, "checkout", "--quiet", "-b", "pr");
	apply(changes);
	git(repo, "checkout", "--quiet", "main");
	apply(["packages/phone/on-main.ts", ...onMain]);
	git(repo, "merge", "--quiet", "--no-ff", "--message", "merge", "pr");
	const clone = join(dir, "clone");
	git(dir, "clone", "--quiet", ...(depth > 0 ? [`--depth=${depth}`] : []), `file://${repo}`, clone);
	return clone;
}

function decide(cwd: string, env: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string; status: number | null } {
	const { stdout, stderr, status } = spawnSync("bash", [SCRIPT], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", ...env },
	});
	return { stdout, stderr, status };
}

describe("skips e2e when a pull request changes only documentation", () => {
	it.each([
		[["README.md"]],
		[["docs/guide.md"]],
		[["docs/research/new/deep.md", "README.md"]],
		[["-docs/guide.md"]],
		[["docs/guide.md => docs/research/guide.md"]],
		[["docs/with space é.md"]],
	])("%j", (changes) => {
		expect(decide(checkOut(changes))).toMatchObject({ stdout: SKIP, status: 0 });
	});
});

describe("runs e2e for any other change", () => {
	it.each([
		[["docs/guide.md", "packages/core/src/a.ts"]],
		[["packages/core/src/a.ts"]],
		[["packages/core/test/a.test.ts"]],
		[["-packages/core/src/a.ts"]],
		[["package.json"]],
		[["package-lock.json"]],
		[["vitest.config.ts"]],
		[[".github/workflows/ci.yml"]],
		[[".github/actions/setup/action.yml"]],
		[["GLOSSARY.md"]],
		[["packages/core/README.md"]],
		[["packages/core/docs/guide.md"]],
		[["docs/logo.svg"]],
		[["docs/guide.mdx"]],
		[["docs.md"]],
		[["unknown"]],
		[["packages/core/src/a.ts => docs/a.md"]],
		[["docs/guide.md => packages/core/src/guide.md"]],
		[["GLOSSARY.md => docs/glossary.md"]],
		[["docs/evil\n::error::x"]],
		[[]],
	])("%j", (changes) => {
		const { stdout, stderr, status } = decide(checkOut(changes));
		expect({ stdout, status }).toEqual({ stdout: RUN, status: 0 });
		// A file name can't start a line of the log, where the runner would read it as a command.
		expect(stderr).not.toMatch(/^::/m);
	});
});

describe("runs e2e when main made the pull request's other change too, so merging adds only documentation", () => {
	it.each([
		["package.json"],
		["-packages/core/src/a.ts"],
		["packages/core/src/a.ts => docs/a.md"],
		["docs/guide.md => packages/core/src/guide.md"],
	])("%j", (change) => {
		const clone = checkOut([change, "README.md"], { onMain: [change] });
		expect(decide(clone)).toMatchObject({ stdout: RUN, status: 0 });
	});
});

describe("runs e2e when the diff isn't known to be the pull request's", () => {
	it("on a push, even of documentation only", () => {
		expect(decide(checkOut(["README.md"]), { GITHUB_EVENT_NAME: "push" })).toMatchObject({ stdout: RUN, status: 0 });
	});

	it.each([1, 2])("in a shallow checkout of depth %i", (depth) => {
		expect(decide(checkOut(["README.md"], { depth }))).toMatchObject({ stdout: RUN, status: 0 });
	});

	it("with more than one merge base", () => {
		git(repo, "checkout", "--quiet", "-b", "pr");
		apply(["docs/guide.md"]);
		git(repo, "checkout", "--quiet", "main");
		apply(["package.json"]);
		git(repo, "branch", "old-main");
		git(repo, "merge", "--quiet", "--no-ff", "--message", "main takes pr", "pr");
		git(repo, "checkout", "--quiet", "pr");
		git(repo, "merge", "--quiet", "--no-ff", "--message", "pr takes main", "old-main");
		git(repo, "checkout", "--quiet", "main");
		git(repo, "merge", "--quiet", "--no-ff", "--message", "merge", "pr");
		expect(decide(repo)).toMatchObject({ stdout: RUN, status: 0 });
	});

	it("on a commit that isn't a merge", () => {
		write("README.md", "changed\n");
		commit("docs");
		expect(decide(repo)).toMatchObject({ stdout: RUN, status: 0 });
	});

	it("outside a repository", () => {
		expect(decide(dir)).toMatchObject({ stdout: RUN, status: 0 });
	});

	it("when git fails partway through the list", () => {
		const clone = checkOut(["README.md"]);
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "git"),
			'#!/bin/sh\ncase $1 in rev-parse) echo false; exit 0 ;; merge-base) echo base; exit 0 ;; esac\nprintf "README.md\\0"\necho "fake: diff failed" >&2\nexit 128\n',
		);
		chmodSync(join(bin, "git"), 0o755);
		const { stdout, stderr, status } = decide(clone, { PATH: `${bin}${delimiter}${process.env.PATH}` });
		expect({ stdout, status }).toEqual({ stdout: RUN, status: 0 });
		expect(stderr).toContain("fake: diff failed");
	});
});
