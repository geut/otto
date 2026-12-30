// The Factory activity panel, decided without a page: whether what it shows is live, the last known or nothing, and why;
// its groups, Factory decisions first; and the line of Otto's each decision leads to. What Otto serves over
// `FactoryActivity`, worded on the phone's clock. Every text of the factory's is data: `visible`, and never markup. Pure,
// so Node's unit tests run it; `activity-panel.ts` draws it.
import { ageText } from "@otto/core/age";
import type { Activity, ActivityDecision, ActivityTicket } from "@otto/core/factory-activity";
import { livenessOf, type NoViewReason, type StaleReason } from "@otto/core/factory-liveness";
import type { PhoneState, Reach } from "./client.ts";
import { type Line, visible } from "./view.ts";

export type Row = {
	readonly key: string;
	readonly ref: string;
	readonly title: string;
	/** Its status, stage, current task and the like, each a line of its own. */
	readonly facts: readonly string[];
	readonly links: readonly { readonly label: string; readonly url: string }[];
	/** On a decision only. */
	readonly decision?: {
		/** Which decision it is, when Otto can tell. */
		readonly id: string | null;
		readonly what: string;
		/** The question asked, or the reason the factory gives; "" for neither. */
		readonly why: string;
		/** Otto's line that told of it, when the Conversation shown has it: else it is decided in the factory. */
		readonly line?: string;
	};
};

export type PanelGroup = {
	readonly id: "decisions" | "running" | "queued" | "paused" | "readyForHandoff" | "other";
	readonly title: string;
	readonly rows: readonly Row[];
	/** What it says with no rows. */
	readonly none: string;
};

export type Panel = {
	readonly state: "live" | "last_known" | "no_data";
	/** The state, and why it isn't live. Without an age, so it changes, and is announced, only when the state does. */
	readonly says: string;
	/** How old what is shown is; "" with nothing shown. */
	readonly age: string;
	/** Said in place of the groups when the view has no ticket at all; "" otherwise. */
	readonly empty: string;
	readonly groups: readonly PanelGroup[];
};

const STALE: Readonly<Record<StaleReason, string>> = {
	no_bridge: "no factory bridge is linked",
	factory_unreachable: "the bridge doesn't reach the factory",
	no_view_since: "the factory can be reached again, but no view of it has come yet",
	read_failed: "the bridge's last try to read the factory failed",
	too_old: "no newer view has come for too long",
};
const NO_VIEW: Readonly<Record<NoViewReason, string>> = {
	no_bridge: STALE.no_bridge,
	factory_unreachable: STALE.factory_unreachable,
	read_failed: STALE.read_failed,
	none_yet: "no view of the factory has come yet",
};
const UNLINKED: Readonly<Record<Reach, string>> = {
	connecting: "the app is still linking to Otto",
	down: "Otto can't be reached",
	logged_out: "your login ended",
	// The Conversation is linked, and what Otto serves of the factory isn't yet.
	up: "Otto hasn't sent the factory's activity yet",
};

const GROUPS = [
	["decisions", "Factory decisions"],
	["running", "Running"],
	["queued", "Queued"],
	["paused", "Paused"],
	["readyForHandoff", "Ready for handoff"],
	["other", "Other open"],
] as const;
/** Shown only with a ticket in them. */
const OPTIONAL: ReadonlySet<string> = new Set(["readyForHandoff", "other"]);

const WHAT: Readonly<Record<ActivityDecision["decision"]["kind"], string>> = {
	question: "An agent asks a question",
	failure: "Failed",
	limit: "Reached a limit",
	handoff: "Waits for your approval",
	unknown: "Needs you, but Otto couldn't read what for",
};

/** The ticket's own `https:` links. */
function linksOf({ issue, pullRequest }: ActivityTicket): Row["links"] {
	const links = [
		{ label: "Issue", url: issue },
		{ label: "Pull request", url: pullRequest },
	];
	return links.flatMap(({ label, url }) => (url !== undefined && /^https:\/\//i.test(url) ? [{ label, url }] : []));
}

const words = (text: string) => visible(text.replaceAll("_", " "));

function rowOf(ticket: ActivityTicket): Row {
	const { key, ref, title, status, stage, task, progress, statusReason, sinceView } = ticket;
	const place = [
		...(status === null ? [] : [`Status: ${words(status)}`]),
		...(stage === null ? [] : [`Stage: ${words(stage)}`]),
	].join(" · ");
	const facts = [
		place,
		task === null ? "" : `Now: ${visible(task)}`,
		progress === null || progress.total === 0 ? "" : `${progress.done} of ${progress.total} steps done`,
		statusReason === null ? "" : visible(statusReason),
		sinceView ? "Newer than the rest of this view" : "",
	];
	return {
		key,
		ref: visible(ref),
		title: title === null ? "" : visible(title),
		facts: facts.filter((fact) => fact !== ""),
		links: linksOf(ticket),
	};
}

function decisionRow(ticket: ActivityDecision, lines: readonly Line[]): Row {
	const { decision, statusReason } = ticket;
	// By its ID, never its words: an earlier decision may have asked the same.
	const line = lines.find(({ id }) => id === decision.line)?.id;
	const why = decision.question ?? statusReason;
	return {
		// The reason is said with the decision, or the question in its place.
		...rowOf({ ...ticket, statusReason: null }),
		decision: {
			id: decision.id,
			what: WHAT[decision.kind],
			why: why === null ? "" : visible(why),
			...(line === undefined ? {} : { line }),
		},
	};
}

function groupsOf(view: NonNullable<Activity["view"]>, lines: readonly Line[], live: boolean): PanelGroup[] {
	return GROUPS.map(([id, title]) => ({
		id,
		title,
		rows: id === "decisions" ? view.decisions.map((ticket) => decisionRow(ticket, lines)) : view[id].map(rowOf),
		none: live ? "None." : "None in the last view.",
	})).filter(({ id, rows }) => rows.length > 0 || !OPTIONAL.has(id));
}

/** What the panel shows at `now`, on the phone's clock. */
export function panelOf(state: Pick<PhoneState, "reach" | "activity" | "entries">, now: number): Panel {
	const { reach, activity, entries } = state;
	const view = activity?.value.view ?? null;
	const known = activity === undefined ? undefined : livenessOf(activity.value, now);
	// Not linked, Otto's last word on the factory is as old as the link, whatever it was.
	const unlinked = reach !== "up" || !activity?.live ? UNLINKED[reach] : undefined;
	if (view === null || known === undefined || known.state === "no_data") {
		const why = unlinked ?? (known?.state === "no_data" ? NO_VIEW[known.why] : UNLINKED.up);
		return { state: "no_data", says: `No data: ${why}.`, age: "", empty: "", groups: [] };
	}
	const why = unlinked ?? (known.state === "last_known" ? STALE[known.why] : undefined);
	const live = why === undefined;
	const groups = groupsOf(view, entries, live);
	const empty = groups.every(({ rows }) => rows.length === 0);
	const nothing = live
		? "Nothing in the factory is open or waiting on you."
		: "Nothing in the factory was open or waiting on you in the last view.";
	return {
		state: live ? "live" : "last_known",
		says: live ? "Live" : `Not live: ${why}.`,
		age: live ? `Read ${ageText(view.at, now)}.` : `Otto's last view of the factory, from ${ageText(view.at, now)}.`,
		empty: empty ? nothing : "",
		groups: empty ? [] : groups,
	};
}

/** The most tickets named in one announcement. */
const NAMED = 3;

/** What a screen reader is told of tickets that came, went, changed group or wait on another decision; "" for nothing. */
export function newsOf(before: Panel, after: Panel): string {
	// Neither coming to have data nor losing it moves a ticket: the state says that.
	if (before.state === "no_data" || after.state === "no_data") return "";
	const placed = ({ groups }: Panel) =>
		new Map(
			groups.flatMap(({ title, rows }) =>
				rows.map(({ key, ref, decision }) => {
					const waits =
						decision === undefined ? "" : [decision.what, decision.why].filter((part) => part !== "").join(": ");
					return [key, { ref, title, waits, id: decision?.id ?? null }] as const;
				}),
			),
		);
	const [was, is] = [placed(before), placed(after)];
	const news = [
		...[...is].flatMap(([key, { ref, title, waits, id }]) => {
			const old = was.get(key);
			if (old?.title !== title) return [`${ref}: ${title}.`];
			// Known on both sides, which decision it is tells, whatever the words.
			if (old.id !== null && id !== null) {
				return old.id === id ? [] : [`${ref} now waits on another decision. ${waits}`];
			}
			return old.waits === waits ? [] : [`What ${ref} waits on changed. ${waits}`];
		}),
		...[...was].filter(([key]) => !is.has(key)).map(([, { ref }]) => `${ref}: no longer open.`),
	];
	return news.length > NAMED ? `${news.length} tickets changed.` : news.join(" ");
}
