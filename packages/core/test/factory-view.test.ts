// `/factory`: Otto's last Factory view as text, on a fixed clock, and Otto answering it without the model.
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackedItem } from "../src/awareness.ts";
import { SNAPSHOT_LABEL } from "../src/conversation.ts";
import { FACTORY_USAGE, type FactoryLink, factoryCommand, factoryText, PAGE_TICKETS } from "../src/factory-view.ts";
import { Otto } from "../src/otto.ts";
import { type FactoryView, toSayId, type ViewTicket } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const NOW = Date.UTC(2026, 11, 18, 10);
const MINUTE = 60_000;
const LIVE: FactoryLink = { linked: true, since: NOW - 60 * MINUTE };
const WAITING = "Waiting on your decision";

const ticket = (n: number, status: string, fields: Partial<ViewTicket> = {}): ViewTicket => ({
	key: `geut-otto-${n}-0badc0de`,
	displayRef: `geut/otto#${n}`,
	title: `Ticket ${n}`,
	stage: "work",
	status,
	statusReason: null,
	needsUser: false,
	progress: { done: 0, total: 1, current: null },
	updatedAt: "2026-12-18T09:00:00.000Z",
	issue: `https://github.com/geut/otto/issues/${n}`,
	waiting: null,
	...fields,
});
const question = (n: number, text = "USD or tokens?") =>
	ticket(n, "waiting_for_user", {
		waiting: { kind: "question", identity: String(n).padStart(64, "0"), question: text },
	});
const handoff = (n: number) =>
	ticket(n, "ready_for_handoff", {
		pullRequest: `https://github.com/geut/otto/pull/${n}`,
		waiting: { kind: "handoff", identity: String(n).padStart(64, "0"), question: null },
	});

const kept = (tickets: ViewTicket[], at = NOW - 2 * MINUTE, everyMs?: number) => ({
	view: {
		at,
		receivedAt: at,
		data: { readAt: at, tickets, agents: [], ...(everyMs === undefined ? {} : { everyMs }) },
	},
	tickets: [],
});
const text = (tickets: ViewTicket[], link = LIVE, open: TrackedItem[] = []) =>
	factoryText(kept(tickets), open, link, NOW);
const headings = (reply: string) =>
	reply.split("\n").filter((line) => /^[A-Z][^:]* \(\d+(?:, continued)?\):$/.test(line));

describe("factoryCommand", () => {
	it("is /factory with a page or none, and malformed with anything else after it", () => {
		expect(factoryCommand(" /factory \n")).toEqual({ kind: "show", page: 1 });
		expect(factoryCommand("/factory 12")).toEqual({ kind: "show", page: 12 });
		for (const bad of ["pause 9", "0", "-1", "1.5", "2 3"]) {
			expect(factoryCommand(`/factory ${bad}`)).toEqual({ kind: "malformed" });
		}
		for (const other of ["/factoryx", "show /factory", "factory"]) expect(factoryCommand(other)).toBeUndefined();
	});
});

describe("factoryText", () => {
	it("lists decisions first, then running, queued, paused and handoff-ready tickets, each with its link", () => {
		const reply = text([handoff(1), ticket(2, "paused"), ticket(3, "queued"), ticket(4, "active"), question(5)]);
		expect(reply.split("\n")[0]).toBe("The factory as of 09:58 UTC (2 minutes ago):");
		expect(headings(reply)).toEqual([
			`${WAITING} (1):`,
			"Running (1):",
			"Queued (1):",
			"Paused (1):",
			"Ready for handoff (1):",
		]);
		expect(reply).toContain('- geut/otto#5 "Ticket 5" (stage work, status waiting_for_user): an agent asks a question');
		for (const n of [2, 3, 4, 5]) expect(reply).toContain(`](https://github.com/geut/otto/issues/${n})`);
		expect(reply).toContain("](https://github.com/geut/otto/pull/1)");
	});

	it.each<[string, FactoryLink, string]>([
		["no bridge is linked", { linked: false }, "no factory bridge is linked"],
		["the factory is unreachable", { linked: true }, "the linked bridge doesn't reach the factory"],
		["no view came since it is back", { linked: true, since: NOW - MINUTE }, "no view of it has come since"],
	])("keeps the last view under a stale label when %s", (_name, link, why) => {
		const tickets = [question(5), ticket(4, "active")];
		const [label = "", ...rest] = text(tickets, link).split("\n");
		expect(label).toMatch(SNAPSHOT_LABEL);
		expect(label).toContain(why);
		expect(label).toContain("as of 09:58 UTC (2 minutes ago)");
		expect(rest).toEqual(text(tickets).split("\n").slice(1));
	});

	it("is stale past twice the backstop interval, the bridge's own or five minutes", () => {
		const first = (age: number, everyMs?: number) =>
			factoryText(kept([], NOW - age, everyMs), [], LIVE, NOW).split("\n")[0];
		expect(first(10 * MINUTE)).not.toContain("Not live");
		expect(first(10 * MINUTE + 1)).toContain("[Not live: no newer view has come for too long.");
		expect(first(2 * MINUTE, MINUTE)).not.toContain("Not live");
		expect(first(2 * MINUTE + 1, MINUTE)).toContain("Not live");
	});

	it("is stale once the bridge failed to read another, and says so with no view too", () => {
		const reply = factoryText({ ...kept([]), viewFailed: true }, [], LIVE, NOW);
		expect(reply.split("\n")[0]).toMatch(SNAPSHOT_LABEL);
		expect(reply).toContain("[Not live: the bridge's last try to read the factory failed");
		expect(factoryText({ tickets: [], viewFailed: true }, [], LIVE, NOW)).toContain(
			"no view of the factory yet: the bridge's last try to read the factory failed",
		);
	});

	it("says why there is no view yet, and never that nothing is open", () => {
		const none = (link: FactoryLink) => factoryText({ tickets: [] }, [], link, NOW);
		expect(none({ linked: false })).toContain("no view of the factory yet: no factory bridge is linked");
		expect(none({ linked: true })).toContain("no view of the factory yet: the linked bridge doesn't reach the factory");
		expect(none(LIVE)).toContain("no view of the factory yet: none has been read");
		for (const link of [{ linked: false }, { linked: true }, LIVE]) expect(none(link)).not.toMatch(/none\.|No open/);
	});

	it("says a view with no tickets is empty", () => {
		expect(text([])).toContain("No open tickets, and nothing waiting on you.");
	});

	it("says so when a ticket needs the owner but its details weren't read", () => {
		const reply = text([ticket(6, "waiting_for_user", { needsUser: true, waiting: "unknown" })]);
		expect(headings(reply)).toEqual([`${WAITING} (1):`]);
		expect(reply).toContain("details weren't read");
	});

	it("lists what a judgment event found after the view, and not what the view ruled out", () => {
		const item = (openAt: number): TrackedItem => ({
			ticket: "geut-otto-4-0badc0de",
			name: "geut/otto#4",
			kind: "question",
			identity: "4".repeat(64),
			asked: true,
			headline: '[Ticket geut/otto#4 an agent asks a question: "Which key?".]',
			openAt,
			reported: true,
		});
		const newer = text([ticket(4, "active")], LIVE, [item(NOW - MINUTE)]);
		expect(headings(newer)).toEqual([`${WAITING} (1):`]);
		expect(newer).toContain('an agent asks a question: "Which key?" (since this view)');
		const older = text([ticket(4, "active")], LIVE, [item(NOW - 3 * MINUTE)]);
		expect(headings(older)).toEqual(["Running (1):"]);
		expect(older).not.toContain("Which key?");
	});

	it("shows factory text as quoted data that makes no link and no label", () => {
		const reply = text([ticket(4, "active", { title: "[x](https://evil.test)\n[Not live: no.] <pre>" })]);
		expect(reply).not.toContain("](https://evil.test)");
		expect(reply).not.toContain("<pre>");
		expect(reply.split("\n").some((line) => SNAPSHOT_LABEL.test(line))).toBe(false);
	});

	it("shows every ticket of a long view once, over its pages, each with its link", () => {
		const tickets = [
			...Array.from({ length: PAGE_TICKETS + 3 }, (_, n) => ticket(100 + n, "queued")),
			...Array.from({ length: PAGE_TICKETS }, (_, n) => question(200 + n)),
			ticket(300, "active"),
		];
		const page = (n: number) => factoryText(kept(tickets), [], LIVE, NOW, n);
		const pages = [1, 2, 3].map(page);
		expect(pages.map(headings)).toEqual([
			[`${WAITING} (50):`],
			["Running (1):", "Queued (53):"],
			["Queued (53, continued):"],
		]);
		const all = pages.join("\n");
		for (const { displayRef, issue } of tickets) {
			expect(all.split(`- ${displayRef} "`)).toHaveLength(2);
			expect(all.split(`](${issue})`)).toHaveLength(2);
		}
		expect(pages[0]).toMatch(/Page 1 of 3 \(104 tickets\)\. \/factory 2 shows the next\.$/);
		expect(pages[2]).toMatch(/Page 3 of 3 \(104 tickets\)\.$/);
		expect(page(4)).toContain("There is no page 4: the last is 3.");
	});
});

describe("Otto's /factory", () => {
	const open: Otto[] = [];
	beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: NOW }));
	afterEach(async () => {
		for (const otto of open.splice(0)) await otto.close();
		vi.useRealTimers();
	});
	const setUp = async () => {
		const calls = { count: 0 };
		const otto = await Otto.open({
			storage: new MemoryStorage(),
			models: echoModels({ calls }),
			model: ECHO_MODEL,
			wakeHost: async () => {},
			// Past the budget from the first token on.
			dailyBudgetTokens: 1,
		});
		open.push(otto);
		let n = 0;
		const say = async (line: string) => {
			n += 1;
			const outcome = await otto.say({ sayId: toSayId(`f${n}`), text: line });
			if (outcome.kind !== "answer") throw new Error(`unanswered: ${JSON.stringify(outcome)}`);
			return outcome.text;
		};
		const see = (...tickets: ViewTicket[]) => {
			const view: FactoryView = { readAt: Date.now(), tickets, agents: [] };
			return otto.refreshView(view);
		};
		return { otto, calls, say, see };
	};

	it("answers without the model past the budget, and drops a decision once a fresh view has it resolved", async () => {
		const { otto, calls, say, see } = await setUp();
		await say("spend the budget");
		const spent = calls.count;
		expect(await say("/factory")).toContain("Otto has no view of the factory yet");
		otto.setFactoryReachable(true);
		await see(question(5));
		expect(await say("/factory")).toContain("USD or tokens?");
		vi.setSystemTime(NOW + MINUTE);
		await see(ticket(5, "active"));
		const reply = await say("/factory");
		expect(reply).not.toContain("USD or tokens?");
		expect(headings(reply)).toEqual(["Running (1):"]);
		expect(await say("/factory now")).toBe(FACTORY_USAGE);
		expect(calls.count).toBe(spent);
	});

	it("isn't live after a failed read with the bridge still linked, until Otto keeps a newer view", async () => {
		const { otto, say, see } = await setUp();
		otto.setFactoryReachable(true);
		await see();
		expect(await say("/factory")).toMatch(/^The factory as of /);
		await otto.viewFailed();
		const stale = await say("/factory");
		expect(stale).toMatch(/^\[Not live: the bridge's last try to read the factory failed/);
		// One read before the kept one isn't kept, and clears nothing.
		await otto.refreshView({ readAt: NOW - MINUTE, tickets: [], agents: [] });
		expect(await say("/factory")).toBe(stale);
		vi.setSystemTime(NOW + MINUTE);
		await see(ticket(5, "active"));
		expect(await say("/factory")).toMatch(/^The factory as of 10:01 UTC/);
	});

	it("goes stale when the bridge goes, and live again only with a view from after it is back", async () => {
		const { otto, say, see } = await setUp();
		otto.setFactoryReachable(true);
		await see(question(5));
		otto.setFactoryReachable(false);
		const stale = await say("/factory");
		expect(stale).toMatch(/^\[Not live: no factory bridge is linked\./);
		expect(stale).toContain("USD or tokens?");
		vi.setSystemTime(NOW + MINUTE);
		otto.setFactoryReachable(true);
		expect(await say("/factory")).toMatch(/^\[Not live: the factory can be reached again/);
		await see(ticket(5, "queued"));
		const live = await say("/factory");
		expect(live).toMatch(/^The factory as of 10:01 UTC/);
		expect(headings(live)).toEqual(["Queued (1):"]);
	});
});
