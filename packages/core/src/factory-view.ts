// `/factory`: Otto's last Factory view as text, answered without the model. It is what Otto last saw, so it says when
// that was, and starts with a label when it may no longer be so: why, and as of when.
import { asOfText } from "./age.ts";
import { linkLine, type TrackedItem } from "./awareness.ts";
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

/** How the factory can be reached now: whether a bridge is linked, and since when it reaches the factory, if it does. */
export type FactoryLink = { readonly linked: boolean; readonly since?: number };

/** How often the bridge reads a view at least, for a view that doesn't say. */
const DEFAULT_EVERY_MS = 5 * 60_000;
/** The most tickets in one reply: the rest are on further pages. */
export const PAGE_TICKETS = 50;

type KeptView = NonNullable<SnapshotValue["view"]>;

/** Why `view` can't be taken for how the factory is now; undefined when it can. */
function whyStale(
	{ at, receivedAt, data }: KeptView,
	failed: boolean,
	{ linked, since }: FactoryLink,
	now: number,
): string | undefined {
	if (!linked) return "no factory bridge is linked";
	if (since === undefined) return "the linked bridge doesn't reach the factory";
	if (receivedAt < since) return "the factory can be reached again, but no view of it has come since";
	if (failed) return "the bridge's last try to read the factory failed (`otto status` on the laptop says why)";
	if (now - at > 2 * (data.everyMs ?? DEFAULT_EVERY_MS)) return "no newer view has come for too long";
	return undefined;
}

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

const SECTIONS = [
	"Waiting on your decision",
	"Running",
	"Queued",
	"Paused",
	"Ready for handoff",
	"Other open",
] as const;
type Section = (typeof SECTIONS)[number];
const SECTION_OF: Readonly<Record<string, Section>> = {
	active: "Running",
	resuming: "Running",
	queued: "Queued",
	paused: "Paused",
	ready_for_handoff: "Ready for handoff",
};

/** A ticket paused or ready for handoff has a heading of its own, unless something in it asks for a decision. */
const decides = (status: string, asked: boolean) => asked || (status !== "paused" && status !== "ready_for_handoff");

const otherSection = ({ status }: { status: string }): Section =>
	Object.hasOwn(SECTION_OF, status) ? (SECTION_OF[status] ?? "Other open") : "Other open";

type Listed = { readonly section: Section; readonly text: string };

function entry(
	section: Section,
	ticket: Pick<ViewTicket, "key" | "displayRef" | "title" | "stage" | "status" | "issue" | "pullRequest">,
	what: string | undefined,
): Listed {
	const { key, displayRef, title, stage, status, issue, pullRequest } = ticket;
	const link = linkLine({
		kind: status === "ready_for_handoff" ? "handoff" : undefined,
		...(issue === undefined ? {} : { issue }),
		...(pullRequest === undefined ? {} : { pullRequest }),
	});
	const text = `- ${word(displayRef ?? key)} ${shown(title)} (stage ${word(stage)}, status ${word(status)})`;
	return { section, text: `${text}${what === undefined ? "" : `: ${what}`}${link === undefined ? "" : `\n  ${link}`}` };
}

function listed(ticket: ViewTicket): Listed {
	const { waiting, status, statusReason } = ticket;
	if (waiting === "unknown") {
		return entry("Waiting on your decision", ticket, "needs you; its details weren't read, so Otto can't say for what");
	}
	if (waiting !== null && decides(status, waiting.question !== null)) {
		const what = plain(happened(waiting.kind, ticket, waiting.question ?? undefined));
		return entry("Waiting on your decision", ticket, what);
	}
	return entry(otherSection(ticket), ticket, statusReason === null ? undefined : shown(statusReason));
}

/** A ticket that a judgment event, read after the view, found waiting: `seen` is the ticket as last read, if known. */
function listedSince(item: TrackedItem, seen: Omit<ViewTicket, "waiting"> | undefined): Listed {
	const what = `${plain(happenedOf(item))} (since this view)`;
	if (seen === undefined) {
		const link = linkLine(item);
		const text = `- ${word(item.name)}: ${what}${link === undefined ? "" : `\n  ${link}`}`;
		return { section: "Waiting on your decision", text };
	}
	const { issue = seen.issue, pullRequest = seen.pullRequest } = item;
	const links = { ...(issue === undefined ? {} : { issue }), ...(pullRequest === undefined ? {} : { pullRequest }) };
	const section = decides(seen.status, item.asked) ? "Waiting on your decision" : otherSection(seen);
	return entry(section, { ...seen, ...links }, what);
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
	if (view === undefined) {
		const why = !link.linked
			? "no factory bridge is linked. Run `otto link` where the factory runs"
			: link.since === undefined
				? "the linked bridge doesn't reach the factory, so none has been read"
				: viewFailed
					? "the bridge's last try to read the factory failed. `otto status` on the laptop says why"
					: "none has been read since the bridge linked. `otto status` on the laptop says why if none comes";
		return `Otto has no view of the factory yet: ${why}.`;
	}
	const since = new Map(open.filter(({ openAt }) => openAt > view.data.readAt).map((item) => [item.ticket, item]));
	const inView = new Map(view.data.tickets.map((ticket) => [ticket.key, ticket]));
	const newer = [...since.values()].map((item) => {
		const read = tickets.find(({ data }) => data.ticket.key === item.ticket)?.data.ticket;
		const before = inView.get(item.ticket);
		return listedSince(item, read === undefined ? before : { ...before, ...read });
	});
	const all = [...newer, ...view.data.tickets.filter(({ key }) => !since.has(key)).map(listed)];

	const why = whyStale(view, viewFailed, link, now);
	const asOf = `as of ${asOfText(view.at, now)}`;
	const lines = [
		why === undefined
			? `The factory ${asOf}:`
			: `[Not live: ${why}. This is Otto's last view of the factory, ${asOf}.]`,
	];
	if (all.length === 0) return [...lines, "No open tickets, and nothing waiting on you."].join("\n");
	const pages = Math.ceil(all.length / PAGE_TICKETS);
	if (page > pages) {
		return [...lines, `There is no page ${page}: the last is ${pages}. /factory shows the first.`].join("\n");
	}
	const [from, to] = [(page - 1) * PAGE_TICKETS, page * PAGE_TICKETS];
	/** Where the section starts among all the tickets, in the order shown. */
	let start = 0;
	for (const section of SECTIONS) {
		const entries = all.filter((one) => one.section === section);
		const here = entries.slice(Math.max(0, from - start), Math.max(0, to - start));
		if (here.length > 0) {
			const count = `${entries.length}${start < from ? ", continued" : ""}`;
			lines.push("", `${section} (${count}):`, ...here.map(({ text }) => text));
		} else if (entries.length === 0 && page === 1 && section === "Waiting on your decision") {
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
