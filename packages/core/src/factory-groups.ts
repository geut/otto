// The kept Factory view in groups, those waiting on the owner's decision first: one grouping for `/factory`'s text and
// for `FactoryActivity`, so they can't disagree. Pure.
import type { AwarenessValue, TrackedItem } from "./awareness.ts";
import type { Activity, ActivityDecision, ActivityTicket } from "./factory-activity.ts";
import type { FactoryLink } from "./factory-liveness.ts";
import { headlineFor, openQuestion } from "./judgment.ts";
import type { AgentBrief, FactoryView, ViewTicket } from "./protocol.ts";
import type { SnapshotValue } from "./snapshot.ts";

export type Group = "decisions" | "running" | "queued" | "paused" | "readyForHandoff" | "other";

const GROUP_OF: Readonly<Record<string, Group>> = {
	active: "running",
	resuming: "running",
	queued: "queued",
	paused: "paused",
	ready_for_handoff: "readyForHandoff",
};
const otherGroup = ({ status }: { status: string }): Group =>
	Object.hasOwn(GROUP_OF, status) ? (GROUP_OF[status] ?? "other") : "other";

/** A ticket paused or ready for handoff has a group of its own, unless something in it asks for a decision. */
const decides = (status: string, asked: boolean) => asked || (status !== "paused" && status !== "ready_for_handoff");

type SeenTicket = Omit<ViewTicket, "waiting">;

/** An open ticket in its group: as the view has it, or as a judgment event read after the view found it waiting. */
export type Grouped = { readonly group: Group } & (
	| { readonly from: "view"; readonly ticket: ViewTicket }
	/** `ticket` is the ticket as last read, with the item's links; undefined when Otto keeps no details of it. */
	| { readonly from: "judgment"; readonly item: TrackedItem; readonly ticket: SeenTicket | undefined }
);

function inView(ticket: ViewTicket): Grouped {
	const { waiting, status } = ticket;
	const decision = waiting === "unknown" || (waiting !== null && decides(status, waiting.question !== null));
	return { group: decision ? "decisions" : otherGroup(ticket), from: "view", ticket };
}

function sinceView(item: TrackedItem, seen: SeenTicket | undefined): Grouped {
	if (seen === undefined) return { group: "decisions", from: "judgment", item, ticket: undefined };
	const { issue = seen.issue, pullRequest = seen.pullRequest } = item;
	const links = { ...(issue === undefined ? {} : { issue }), ...(pullRequest === undefined ? {} : { pullRequest }) };
	const group = decides(seen.status, item.asked) ? "decisions" : otherGroup(seen);
	return { group, from: "judgment", item, ticket: { ...seen, ...links } };
}

/**
 * Every open ticket of `view` once, in its group. What a judgment event found waiting after the view was read (`open`,
 * the tracked items) takes its ticket's place, and comes first: Otto has told the owner of it by then. `tickets` are the
 * Snapshot's ticket details.
 */
export function groupTickets(
	view: FactoryView,
	tickets: SnapshotValue["tickets"],
	open: readonly TrackedItem[],
): Grouped[] {
	const since = new Map(open.filter(({ openAt }) => openAt > view.readAt).map((item) => [item.ticket, item]));
	const known = new Map(view.tickets.map((ticket) => [ticket.key, ticket]));
	const newer = [...since.values()].map((item) => {
		const read = tickets.find(({ data }) => data.ticket.key === item.ticket)?.data.ticket;
		const before = known.get(item.ticket);
		return sinceView(item, read === undefined ? before : { ...before, ...read });
	});
	return [...newer, ...view.tickets.filter(({ key }) => !since.has(key)).map(inView)];
}

const linksOf = ({ issue, pullRequest }: { readonly issue?: string; readonly pullRequest?: string }) => ({
	...(issue === undefined ? {} : { issue }),
	...(pullRequest === undefined ? {} : { pullRequest }),
});

/** The number of a progress step, with or without how many there are: `02/03 `, `02: `. */
const COUNT = /^\s*\d+(?:\s*\/\s*\d+)?\s*[:.)–—-]*(?:\s+|$)/;

/**
 * Whether a task's text may be a path. Any with a slash may, whatever its words: `tasks/my first task` is a directory as
 * well as `Read/write split` is a description, and a path is never served.
 */
const mayBePath = (text: string) => /[\\/]/.test(text);

/** The agent's task, else the progress step with its number; neither when it may be a path. */
function taskOf(agent: AgentBrief | undefined, step: string | null): string | null {
	const task = agent?.task ?? null;
	if (task !== null && !mayBePath(task)) return task;
	return step === null || mayBePath(step.replace(COUNT, "")) ? null : step;
}

/** The ticket's fields a client gets, each named: nothing else that Otto keeps of it is served. */
function seenTicket(ticket: SeenTicket, agents: readonly AgentBrief[], sinceView: boolean): ActivityTicket {
	const { key, displayRef, title, stage, status, statusReason, progress } = ticket;
	const agent = agents.find((running) => running.ticket === key && running.task !== null);
	return {
		key,
		ref: displayRef ?? key,
		title,
		stage,
		status,
		statusReason,
		task: taskOf(agent, progress.current),
		progress: { done: progress.done, total: progress.total },
		...linksOf(ticket),
		sinceView,
	};
}

/** The same for a ticket known only from its tracked item. */
const unseenTicket = (item: TrackedItem): ActivityTicket => ({
	key: item.ticket,
	ref: item.name,
	title: null,
	stage: null,
	status: null,
	statusReason: null,
	task: null,
	progress: null,
	...linksOf(item),
	sinceView: true,
});

function activityTicket(one: Grouped, agents: readonly AgentBrief[]): ActivityTicket {
	if (one.from === "view") return seenTicket(one.ticket, agents, false);
	return one.ticket === undefined ? unseenTicket(one.item) : seenTicket(one.ticket, agents, true);
}

/** The headline Otto's line about an item starts with, if it told the owner; else the one it would have. */
const headlineOf = ({ headline, reported, toldAs = null }: TrackedItem) => (reported ? toldAs : headline);

/** The IDs of Otto's lines in the Conversation, by the post each is (`TrackedItem.toldBy`). */
export type PostLines = Readonly<Record<string, string>>;
const postOf = (item: TrackedItem | undefined, lines: PostLines) =>
	item?.reported && item.toldBy !== undefined ? (lines[item.toldBy] ?? null) : null;

function decisionOf(
	one: Grouped,
	tickets: SnapshotValue["tickets"],
	known: readonly TrackedItem[],
	lines: PostLines,
): ActivityDecision["decision"] {
	if (one.from === "judgment") {
		const { item } = one;
		const read = tickets.find(({ data }) => data.ticket.key === item.ticket)?.data;
		const question = read === undefined ? undefined : openQuestion(item.kind, read);
		// The details may be of another read than the item's: its question is only the one its headline was made with.
		const own = read !== undefined && headlineFor(item.name, item.kind, read.ticket, question) === item.headline;
		return {
			kind: item.kind,
			id: item.asked ? item.identity : null,
			question: own ? (question ?? null) : null,
			headline: headlineOf(item),
			reported: item.reported,
			line: postOf(item, lines),
		};
	}
	const { ticket } = one;
	const { waiting } = ticket;
	if (waiting === null || waiting === "unknown") {
		// Nothing ties what Otto told of the ticket before to what it waits for now: it may be another decision since.
		return { kind: "unknown", id: null, question: null, headline: null, reported: false, line: null };
	}
	const { kind, identity, question } = waiting;
	const same = known.filter((tracked) => tracked.identity === identity);
	const item = same.findLast(({ reported }) => reported) ?? same.at(-1);
	return {
		kind,
		id: question === null ? null : identity,
		question,
		headline:
			item === undefined
				? headlineFor(ticket.displayRef ?? ticket.key, kind, ticket, question ?? undefined)
				: headlineOf(item),
		reported: item?.reported ?? false,
		line: postOf(item, lines),
	};
}

/** What `FactoryActivity` serves of the Snapshot, the tracked items, the link and the lines of Otto's posts. */
export function activityOf(
	{ view, viewFailed = false, tickets }: Pick<SnapshotValue, "view" | "viewFailed" | "tickets">,
	{ open, evicted = [] }: Pick<AwarenessValue, "open" | "evicted">,
	link: FactoryLink,
	lines: PostLines,
): Activity {
	if (view === undefined) return { link, viewFailed, view: null };
	const { at, receivedAt, data } = view;
	const all = groupTickets(data, tickets, open);
	const known = [...evicted, ...open];
	const group = (name: Exclude<Group, "decisions">) =>
		all.filter((one) => one.group === name).map((one) => activityTicket(one, data.agents));
	return {
		link,
		viewFailed,
		view: {
			at,
			receivedAt,
			...(data.everyMs === undefined ? {} : { everyMs: data.everyMs }),
			decisions: all
				.filter((one) => one.group === "decisions")
				.map((one) => ({ ...activityTicket(one, data.agents), decision: decisionOf(one, tickets, known, lines) })),
			running: group("running"),
			queued: group("queued"),
			paused: group("paused"),
			readyForHandoff: group("readyForHandoff"),
			other: group("other"),
		},
	};
}
