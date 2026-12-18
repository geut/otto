import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TicketData } from "@otto/core/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { EventState, EventStateError, type PendingJudgment } from "../src/event-state.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "otto-events-")), "nested", "events.json");

const opened: EventState[] = [];
afterEach(() => {
	for (const state of opened.splice(0)) state.close();
});
/** Open the state, as one `otto link` does; closed after the test. */
const open = (path: string, options?: { maxSeen?: number }) => {
	const state = new EventState(path, options);
	opened.push(state);
	return state;
};
/** Open the state again, as the next `otto link` would: the last owner gives it up first. */
const reopen = (path: string, options?: { maxSeen?: number }) => {
	for (const state of opened.splice(0)) state.close();
	return open(path, options);
};

const data: TicketData = {
	ticket: {
		key: "geut-otto-8-3e8e6d10",
		displayRef: "geut/otto#8",
		title: "Judgment events",
		stage: "work",
		status: "waiting_for_user",
		statusReason: null,
		needsUser: true,
		progress: { done: 0, total: 3, current: null },
		updatedAt: "2026-12-18T10:00:00.000Z",
	},
	attention: [{ kind: "agent_question", status: "open", question: "Which way?" }],
	runs: [],
	moreRuns: false,
	newerRuns: false,
};
const judgment = (revision: number): Omit<PendingJudgment, "identity"> => ({
	revision,
	ticket: "geut-otto-8-3e8e6d10",
	kind: "question",
	data,
	readAt: 1_766_052_000_000,
});
const revisions = (state: EventState) => state.pending().map(({ revision }) => revision);

describe("the event state file", () => {
	it("starts with no revision and nothing waiting", () => {
		const state = open(file());
		expect(state.revision).toBeUndefined();
		expect(state.pending()).toEqual([]);
	});

	it("keeps the revision, the pending judgments and the seen identities across restarts, owner-only", () => {
		const path = file();
		const state = open(path);
		state.handled(3);
		expect(state.judged("a", judgment(4))).toBe(true);
		expect(state.judged("a", judgment(5))).toBe(false);
		const again = reopen(path);
		expect(again.revision).toBe(5);
		expect(again.pending()).toEqual([expect.objectContaining(judgment(4))]);
		expect(again.hasSeen("a")).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		// Written by rename: no temporary file is left beside it, only the (empty-of-secrets) lock file, owner-only.
		again.close();
		expect(readdirSync(join(path, "..")).sort()).toEqual(["events.json", "events.json.lock"]);
		expect(statSync(`${path}.lock`).mode & 0o777).toBe(0o600);
	});

	it("keeps only fingerprints of identities, never the identity itself", () => {
		const path = file();
		const secret = "fct_otto-test-token-0123456789abcdef";
		const state = open(path);
		expect(state.judged(`geut-otto-8-3e8e6d10 question attention:${secret}`, judgment(1))).toBe(true);
		expect(readFileSync(path, "utf8")).not.toContain(secret);
		const again = reopen(path);
		expect(again.judged(`geut-otto-8-3e8e6d10 question attention:${secret}`, judgment(2))).toBe(false);
		expect(again.revision).toBe(2);
		expect(revisions(again)).toEqual([1]);
	});

	it("keeps only the latest identities", () => {
		const path = file();
		const state = open(path, { maxSeen: 2 });
		state.judged("a", judgment(1));
		state.judged("b", judgment(2));
		state.judged("c", judgment(3));
		expect(JSON.parse(readFileSync(path, "utf8")).seen).toHaveLength(2);
	});

	it("never enqueues a judgment again while it waits, even once its identity left the latest", () => {
		const path = file();
		const state = open(path, { maxSeen: 2 });
		state.judged("a", judgment(1));
		state.judged("b", judgment(2));
		state.judged("c", judgment(3));
		// "a" is no longer among the latest two identities, but its judgment still waits.
		expect(JSON.parse(readFileSync(path, "utf8")).seen).not.toContain(state.pending()[0]?.identity);
		expect(state.judged("a", judgment(4))).toBe(false);
		const again = reopen(path, { maxSeen: 2 });
		expect(again.judged("a", judgment(5))).toBe(false);
		expect(revisions(again)).toEqual([1, 2, 3]);
		expect(again.revision).toBe(5);
	});

	it("forgets a judgment Otto acknowledged, and never makes it again", () => {
		const path = file();
		const state = open(path, { maxSeen: 1 });
		state.judged("a", judgment(1));
		state.judged("b", judgment(2));
		expect(state.delivered(1)).toBe(true);
		expect(state.delivered(1)).toBe(false);
		expect(revisions(state)).toEqual([2]);
		expect(state.revision).toBe(2);
		const again = reopen(path, { maxSeen: 1 });
		expect(revisions(again)).toEqual([2]);
		// Its identity is the latest seen, so a later event on the same state finds it.
		expect(again.judged("a", judgment(3))).toBe(false);
		expect(revisions(again)).toEqual([2]);
	});

	it("refuses a damaged file, naming no path", () => {
		const path = file();
		reopen(path).handled(1);
		writeFileSync(path, readFileSync(path, "utf8").slice(0, 8));
		for (const state of opened.splice(0)) state.close();
		expect(() => new EventState(path)).toThrow(EventStateError);
		expect(() => new EventState(path)).toThrow(/OTTO_HOME\/events.json\) can't be read: it isn't JSON/);
		writeFileSync(path, JSON.stringify({ revision: -1, judgments: [], seen: [] }));
		expect(() => new EventState(path)).toThrow(/can't be read: \/revision/);
		writeFileSync(path, JSON.stringify({ revision: 1, judgments: [], seen: ["a raw identity"] }));
		expect(() => new EventState(path)).toThrow(/can't be read: \/seen/);
		try {
			new EventState(path);
		} catch (error) {
			expect((error as Error).message).not.toContain(path);
		}
		// A refused file leaves no lock held.
		expect(() => open(path)).toThrow(/can't be read/);
	});

	it("keeps the old state when the new one can't be written, naming no path", () => {
		const path = file();
		const state = open(path);
		state.handled(1);
		const dir = join(path, "..");
		chmodSync(dir, 0o500);
		try {
			expect(() => state.handled(2)).toThrow(/OTTO_HOME\/events.json\) can't be written: E/);
			expect(() => state.judged("x", judgment(3))).toThrow(EventStateError);
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(state.revision).toBe(1);
		expect(state.pending()).toEqual([]);
		expect(state.hasSeen("x")).toBe(false);
		expect(reopen(path).revision).toBe(1);
	});

	it("makes its directory owner-only when it makes it", () => {
		const root = mkdtempSync(join(tmpdir(), "otto-events-"));
		const path = join(root, "home", "events.json");
		open(path).handled(1);
		expect(statSync(join(root, "home")).mode & 0o777).toBe(0o700);
	});
});

describe("one owner of the event state", () => {
	it("refuses a second owner until the first gives it up, and writes nothing once given up", () => {
		const path = file();
		const first = open(path);
		first.handled(1);
		expect(() => new EventState(path)).toThrow(/in use by another otto link/);
		first.close();
		expect(() => first.handled(2)).toThrow(EventStateError);
		const second = open(path);
		expect(second.revision).toBe(1);
	});

	it("admits exactly one of several processes racing for a lock left by one that was killed", async () => {
		const path = file();
		reopen(path).handled(1);
		for (const state of opened.splice(0)) state.close();
		const holder = hold(path, 2);
		expect(await holder.said).toBe("owner");
		expect(() => new EventState(path)).toThrow(/in use by another otto link/);
		await holder.kill("SIGKILL");
		// The crashed owner's lock file is still there; several contenders start together.
		expect(existsSync(`${path}.lock`)).toBe(true);
		const contenders = [3, 4, 5, 6].map((revision) => hold(path, revision));
		const said = await Promise.all(contenders.map(({ said }) => said));
		expect(said.filter((word) => word === "owner")).toHaveLength(1);
		expect(said.filter((word) => word === "refused")).toHaveLength(3);
		const winner = [3, 4, 5, 6][said.indexOf("owner")];
		expect(JSON.parse(readFileSync(path, "utf8")).revision).toBe(winner);
		await Promise.all(contenders.map((contender) => contender.kill("SIGKILL")));
		expect(open(path).revision).toBe(winner);
	});
});

const holder = fileURLToPath(new URL("./fixtures/hold-event-state.ts", import.meta.url));
const holders: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const kill of holders.splice(0)) await kill();
});

/** Another process taking the state: `said` is `owner` or `refused`. */
function hold(path: string, revision: number) {
	const child = spawn(process.execPath, [holder, path, `${revision}`]);
	let out = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const said = new Promise<string>((resolve, reject) => {
		child.stdout.on("data", () => {
			if (out.includes("\n")) resolve(out.split(" ")[0]?.trim() ?? "");
		});
		child.once("exit", () => (out.includes("\n") ? undefined : reject(new Error(`exited without a word: ${out}`))));
	});
	const kill = async (signal: NodeJS.Signals = "SIGTERM") => {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal);
		await exited;
	};
	holders.push(kill);
	return { said, kill };
}
