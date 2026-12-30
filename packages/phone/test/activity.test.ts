import type { Activity, ActivityDecision, ActivityTicket } from "@otto/core/factory-activity";
import { describe, expect, it } from "vitest";
import { newsOf, type Panel, panelOf } from "../src/activity.ts";
import type { PhoneState } from "../src/client.ts";
import type { Line } from "../src/view.ts";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 18, 10);

const ticket = (n: number, fields: Partial<ActivityTicket> = {}): ActivityTicket => ({
	key: `geut-otto-${n}-0badc0de`,
	ref: `geut/otto#${n}`,
	title: `Ticket ${n}`,
	stage: "work",
	status: "active",
	statusReason: null,
	task: null,
	progress: null,
	sinceView: false,
	...fields,
});
const headline = (n: number, text = "USD?") => `[Ticket geut/otto#${n} an agent asks a question: "${text}".]`;
const decision = (
	n: number,
	of: Partial<ActivityDecision["decision"]> = {},
	fields: Partial<ActivityTicket> = {},
): ActivityDecision => ({
	...ticket(n, { status: "waiting_for_user", ...fields }),
	decision: {
		kind: "question",
		id: `asked-${n}`,
		question: "USD?",
		headline: headline(n),
		reported: true,
		line: null,
		...of,
	},
});
type View = NonNullable<Activity["view"]>;
const activity = (view: Partial<View> | null, fields: Partial<Activity> = {}): Activity => ({
	link: { linked: true, since: NOW - 60 * MINUTE },
	viewFailed: false,
	view:
		view === null
			? null
			: {
					at: NOW - 2 * MINUTE,
					receivedAt: NOW - 2 * MINUTE,
					decisions: [],
					running: [],
					queued: [],
					paused: [],
					readyForHandoff: [],
					other: [],
					...view,
				},
	...fields,
});
const shown = (value: Activity | undefined, state: Partial<PhoneState> = {}, live = true, now = NOW): Panel =>
	panelOf({ reach: "up", entries: [], ...(value === undefined ? {} : { activity: { value, live } }), ...state }, now);
const otto = (id: string, text: string): Line => ({ id, who: "otto", text });
const ids = ({ groups }: Panel) => groups.map(({ id, rows }) => [id, rows.map(({ ref }) => ref)]);

describe("the Factory activity panel", () => {
	it("lists every Factory decision first, then Running, Queued and Paused, and the others only with a ticket", () => {
		const some = { decisions: [decision(1), decision(2)], running: [ticket(3)], paused: [ticket(4)] };
		expect(ids(shown(activity(some)))).toEqual([
			["decisions", ["geut/otto#1", "geut/otto#2"]],
			["running", ["geut/otto#3"]],
			["queued", []],
			["paused", ["geut/otto#4"]],
		]);
		const more = { ...some, readyForHandoff: [ticket(5)], other: [ticket(6)] };
		expect(ids(shown(activity(more))).slice(4)).toEqual([
			["readyForHandoff", ["geut/otto#5"]],
			["other", ["geut/otto#6"]],
		]);
	});

	it("gives a ticket's status, stage, task and progress when known", () => {
		const known = ticket(1, { task: "02 Wire it", progress: { done: 1, total: 3 }, statusReason: "Going well" });
		const unknown = ticket(2, { title: null, status: null, stage: null });
		const rows = shown(activity({ running: [known, unknown] })).groups[1]?.rows;
		expect(rows?.[0]).toMatchObject({
			title: "Ticket 1",
			facts: ["Status: active · Stage: work", "Now: 02 Wire it", "1 of 3 steps done", "Going well"],
		});
		expect(rows?.[1]).toMatchObject({ ref: "geut/otto#2", title: "", facts: [] });
	});

	it("says an empty factory is live, and that nothing is open or waiting", () => {
		expect(shown(activity({}))).toEqual({
			state: "live",
			says: "Live",
			age: "Read 2 minutes ago.",
			empty: "Nothing in the factory is open or waiting on you.",
			groups: [],
		});
	});

	it("never says empty is so now while it isn't live", () => {
		const unlinked = { link: { linked: false } };
		expect(shown(activity({}, unlinked)).empty).toMatch(/was open or waiting on you in the last view/);
		const [, , queued] = shown(activity({ running: [ticket(1)] }, unlinked)).groups;
		expect(queued?.none).toBe("None in the last view.");
	});

	it.each([
		["no bridge", { link: { linked: false } }, "no factory bridge is linked"],
		["no factory", { link: { linked: true } }, "the bridge doesn't reach the factory"],
		["a failed read", { viewFailed: true }, "the bridge's last try to read the factory failed"],
		["no view since", { link: { linked: true, since: NOW } }, "the factory can be reached again, but no view"],
	])("with %s, says why it isn't live and how old it is; with no view, shows no groups", (_, fields, why) => {
		const last = shown(activity({ running: [ticket(1)] }, fields));
		expect(last.state).toBe("last_known");
		expect(last.says).toContain(`Not live: ${why}`);
		expect(last.age).toBe("Otto's last view of the factory, from 2 minutes ago.");
		expect(last.groups[1]?.rows).toHaveLength(1);
		const none = shown(activity(null, fields));
		expect(none).toMatchObject({ state: "no_data", age: "", empty: "", groups: [] });
		expect(none.says).toMatch(/^No data: /);
	});

	it("stops being live on the phone's clock, when no newer view comes", () => {
		const value = activity({ everyMs: MINUTE, at: NOW });
		expect(shown(value).state).toBe("live");
		expect(shown(value, {}, true, NOW + 3 * MINUTE)).toMatchObject({
			state: "last_known",
			says: "Not live: no newer view has come for too long.",
			age: "Otto's last view of the factory, from 3 minutes ago.",
		});
	});

	it("isn't live while the phone isn't linked, whatever Otto last said", () => {
		const value = activity({ running: [ticket(1)] });
		expect(shown(value, { reach: "down" }, false).says).toBe("Not live: Otto can't be reached.");
		expect(shown(value, { reach: "logged_out" }, false).says).toBe("Not live: your login ended.");
		expect(shown(value, {}, false).state).toBe("last_known");
		expect(shown(undefined, { reach: "connecting" }).says).toBe("No data: the app is still linking to Otto.");
		expect(shown(undefined).state).toBe("no_data");
	});

	it("keeps the factory's text as text, and links only to https:", () => {
		const hostile = ticket(1, {
			title: "<img src=x> [a](https://evil.test) \u202e\u001b[2J",
			issue: "javascript:alert(1)",
			pullRequest: "https://github.com/geut/otto/pull/1",
		});
		const row = shown(activity({ running: [hostile] })).groups[1]?.rows[0];
		expect(row?.title).toBe("<img src=x> [a](https://evil.test) \\u202e^[[2J");
		expect(row?.links).toEqual([{ label: "Pull request", url: "https://github.com/geut/otto/pull/1" }]);
	});
});

describe("where a Factory decision leads", () => {
	const row = (one: ActivityDecision, entries: Line[]) =>
		shown(activity({ decisions: [one] }), { entries }).groups[0]?.rows[0];

	it("is the line of Otto's that told of it, whatever others say the same", () => {
		const lines = [otto("1", headline(1)), otto("2", headline(1)), otto("3", headline(1))];
		const seen = row(decision(1, { line: "2" }), lines);
		expect(seen?.decision).toEqual({ id: "asked-1", what: "An agent asks a question", why: "USD?", line: "2" });
	});

	it("is the ticket itself while its own line isn't shown, though an earlier decision's asked the same", () => {
		const issue = "https://github.com/geut/otto/issues/1";
		const earlier = [otto("1", `${headline(1)}\nold`)];
		// Its post still to come, then its post out of the Conversation shown.
		for (const line of [null, "0"]) {
			const seen = row(decision(1, { line }, { issue }), earlier);
			expect(seen?.decision).toEqual({ id: "asked-1", what: "An agent asks a question", why: "USD?" });
			expect(seen?.links).toEqual([{ label: "Issue", url: issue }]);
		}
	});

	it("gives the factory's reason, once, when there is no question", () => {
		const failed = decision(
			1,
			{ kind: "failure", id: null, question: null },
			{ statusReason: "Tests fail", status: "failed" },
		);
		const seen = row(failed, []);
		expect(seen?.decision).toEqual({ id: null, what: "Failed", why: "Tests fail" });
		expect(seen?.facts).toEqual(["Status: failed · Stage: work"]);
	});
});

describe("what a screen reader is told of the tickets", () => {
	const before = shown(activity({ decisions: [decision(1)], running: [ticket(2)] }));

	it("is which moved, came or went", () => {
		const after = shown(activity({ running: [ticket(3)], paused: [ticket(2)] }));
		expect(newsOf(before, after)).toBe("geut/otto#3: Running. geut/otto#2: Paused. geut/otto#1: no longer open.");
	});

	const waitsOn = (of: Partial<ActivityDecision["decision"]>, entries: Line[] = []) =>
		shown(activity({ decisions: [decision(1, of)], running: [ticket(2)] }), { entries });

	it("is the decision a ticket waits on now, when another took its place, though it asks the same", () => {
		expect(newsOf(before, waitsOn({ id: "asked-11", question: "Which port?" }))).toBe(
			"geut/otto#1 now waits on another decision. An agent asks a question: Which port?",
		);
		const same = "geut/otto#1 now waits on another decision. An agent asks a question: USD?";
		const pending = waitsOn({ id: "asked-11" });
		expect(newsOf(before, pending)).toBe(same);
		// Its own line coming later is no news: it is the same decision.
		const posted = waitsOn({ id: "asked-11", line: "2" }, [otto("2", headline(1))]);
		expect(newsOf(pending, posted)).toBe("");
		expect(newsOf(before, posted)).toBe(same);
	});

	it("is what changed, and not that it is another decision, when Otto can't tell which it is", () => {
		const failed = waitsOn({ kind: "failure", id: null, question: null });
		expect(newsOf(before, failed)).toBe("What geut/otto#1 waits on changed. Failed");
		expect(newsOf(failed, failed)).toBe("");
		const unread = waitsOn({ kind: "unknown", id: null, question: null });
		expect(newsOf(before, unread)).toBe(
			"What geut/otto#1 waits on changed. Needs you, but Otto couldn't read what for",
		);
	});

	it("is a count for many, and nothing when none moved or the data came or went", () => {
		const many = shown(activity({ queued: [4, 5, 6, 7].map((n) => ticket(n)) }));
		expect(newsOf(before, many)).toBe("6 tickets changed.");
		expect(newsOf(before, before)).toBe("");
		expect(newsOf(shown(undefined), before)).toBe("");
	});
});
