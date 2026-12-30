// `/factory`: Otto's last Factory view as text, answered without the model. It is what Otto last saw, so it says when
// that was, and starts with a label when it may no longer be so: why, and as of when.
import { asOfText } from "./age.ts";
import { linkLine, type TrackedItem } from "./awareness.ts";
import { type Group, type Grouped, groupTickets } from "./factory-groups.ts";
import { type FactoryLink, type NoViewReason, type StaleReason, whyNoView, whyStale } from "./factory-liveness.ts";
import { happened, happenedOf } from "./judgment.ts";
import type { ViewTicket } from "./protocol.ts";
import type { SnapshotValue } from "./snapshot.ts";

/** A `/factory` line: show a page of the view (the first when it names none), or one Otto can't read. Undefined for any other line. */
export type FactoryCommand = { kind: "show"; page: number } | { kind: "malformed" };

export function factoryCommand(text: string): FactoryCommand | undefined {
	const match = /^\/factory(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const page = match[1] ?? "1";
	return /^[1-9]\d{0,5}$/.test(page) ? { kind: "show", page: Number(page) } : { kind: "malformed" };
}

export const FACTORY_USAGE =
	"Usage: /factory shows Otto's last view of the factory: what waits on your decision, and the other open tickets. " +
	"/factory <page> shows a further page of a long one. It changes nothing.";

export type { FactoryLink } from "./factory-liveness.ts";

/** The most tickets in one reply: the rest are on further pages. */
export const PAGE_TICKETS = 50;

/** Why the view can't be taken for how the factory is now. */
const STALE: Readonly<Record<StaleReason, string>> = {
	no_bridge: "no factory bridge is linked",
	factory_unreachable: "the linked bridge doesn't reach the factory",
	no_view_since: "the factory can be reached again, but no view of it has come since",
	read_failed: "the bridge's last try to read the factory failed (`otto status` on the laptop says why)",
	too_old: "no newer view has come for too long",
};

const NO_VIEW: Readonly<Record<NoViewReason, string>> = {
	no_bridge: "no factory bridge is linked. Run `otto link` where the factory runs",
	factory_unreachable: "the linked bridge doesn't reach the factory, so none has been read",
	read_failed: "the bridge's last try to read the factory failed. `otto status` on the laptop says why",
	none_yet: "none has been read since the bridge linked. `otto status` on the laptop says why if none comes",
};

/** What breaks a line, controls a terminal, or sets the direction of the text around it. */
const CONTROLS = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
/** Factory text on one line, with nothing in it that a client could take for a link, or for a tag that hides one. */
const plain = (text: string) =>
	text
		.replace(CONTROLS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
		.replaceAll("](", "] (")
		.replace(/<(?=[a-z/!?])/gi, "< ");
/** The same, quoted. */
const shown = (text: string) => plain(JSON.stringify(text));
/** A stage, a status or a name: as it is when it is one plain word, as the factory's own are, else quoted. */
const word = (text: string) => (/^[\w./#-]+$/.test(text) ? text : shown(text));

/** The groups' headings, in the order shown. */
const SECTIONS: ReadonlyArray<readonly [Group, string]> = [
	["decisions", "Waiting on your decision"],
	["running", "Running"],
	["queued", "Queued"],
	["paused", "Paused"],
	["readyForHandoff", "Ready for handoff"],
	["other", "Other open"],
];

function ticketEntry(
	ticket: Pick<ViewTicket, "key" | "displayRef" | "title" | "stage" | "status" | "issue" | "pullRequest">,
	what: string | undefined,
): string {
	const { key, displayRef, title, stage, status, issue, pullRequest } = ticket;
	const link = linkLine({
		kind: status === "ready_for_handoff" ? "handoff" : undefined,
		...(issue === undefined ? {} : { issue }),
		...(pullRequest === undefined ? {} : { pullRequest }),
	});
	const text = `- ${word(displayRef ?? key)} ${shown(title)} (stage ${word(stage)}, status ${word(status)})`;
	return `${text}${what === undefined ? "" : `: ${what}`}${link === undefined ? "" : `\n  ${link}`}`;
}

function entry(one: Grouped): string {
	if (one.from === "judgment") {
		const { item, ticket } = one;
		const what = `${plain(happenedOf(item))} (since this view)`;
		if (ticket !== undefined) return ticketEntry(ticket, what);
		const link = linkLine(item);
		return `- ${word(item.name)}: ${what}${link === undefined ? "" : `\n  ${link}`}`;
	}
	const { ticket, group } = one;
	const { waiting, statusReason } = ticket;
	if (waiting === "unknown") {
		return ticketEntry(ticket, "needs you; its details weren't read, so Otto can't say for what");
	}
	if (waiting !== null && group === "decisions") {
		return ticketEntry(ticket, plain(happened(waiting.kind, ticket, waiting.question ?? undefined)));
	}
	return ticketEntry(ticket, statusReason === null ? undefined : shown(statusReason));
}

/**
 * What `/factory` answers: the last view's tickets, those waiting on the owner's decision first, and when it was read.
 * What a judgment event found waiting after the view was read (`open`, the tracked items) is listed too, as Otto has
 * told the owner of it by then. With no view, it says so, and why. A long view comes in pages: `page` is the one shown.
 */
export function factoryText(
	{ view, viewFailed = false, tickets }: Pick<SnapshotValue, "view" | "viewFailed" | "tickets">,
	open: readonly TrackedItem[],
	link: FactoryLink,
	now: number,
	page = 1,
): string {
	if (view === undefined) return `Otto has no view of the factory yet: ${NO_VIEW[whyNoView({ link, viewFailed })]}.`;
	const all = groupTickets(view.data, tickets, open);

	const { at, receivedAt, data } = view;
	const kept = { at, receivedAt, ...(data.everyMs === undefined ? {} : { everyMs: data.everyMs }) };
	const why = whyStale(kept, { link, viewFailed }, now);
	const asOf = `as of ${asOfText(view.at, now)}`;
	const lines = [
		why === undefined
			? `The factory ${asOf}:`
			: `[Not live: ${STALE[why]}. This is Otto's last view of the factory, ${asOf}.]`,
	];
	if (all.length === 0) return [...lines, "No open tickets, and nothing waiting on you."].join("\n");
	const pages = Math.ceil(all.length / PAGE_TICKETS);
	if (page > pages) {
		return [...lines, `There is no page ${page}: the last is ${pages}. /factory shows the first.`].join("\n");
	}
	const [from, to] = [(page - 1) * PAGE_TICKETS, page * PAGE_TICKETS];
	/** Where the section starts among all the tickets, in the order shown. */
	let start = 0;
	for (const [group, section] of SECTIONS) {
		const entries = all.filter((one) => one.group === group);
		const here = entries.slice(Math.max(0, from - start), Math.max(0, to - start));
		if (here.length > 0) {
			const count = `${entries.length}${start < from ? ", continued" : ""}`;
			lines.push("", `${section} (${count}):`, ...here.map(entry));
		} else if (entries.length === 0 && page === 1 && group === "decisions") {
			lines.push("", `${section}: none.`);
		}
		start += entries.length;
	}
	if (pages > 1) {
		const next = page < pages ? ` /factory ${page + 1} shows the next.` : "";
		lines.push("", `Page ${page} of ${pages} (${all.length} tickets).${next}`);
	}
	return lines.join("\n");
}
