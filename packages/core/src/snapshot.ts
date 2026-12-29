// Otto's Snapshot of the factory: the last status, stats and ticket details it read, each stamped with when it was
// read. Successful reads refresh it; when the bridge or the factory can't be reached, the read tools answer from it and
// say how old it is. It is a pi-durable document, so it lives in Otto's own storage and outlives a restart.
// Session-log text never enters it.
import { defineDoc, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { asOfText } from "./age.ts";
import { type FactoryView, isoTime, type StatsData, type StatusData, type TicketData, viewStatus } from "./protocol.ts";

/** How many ticket details the Snapshot keeps: the most recently read ones. */
export const SNAPSHOT_TICKETS = 10;

/** A part of the Snapshot: what was read, and when (epoch milliseconds, the Harness clock). */
export type Stamped<T> = { readonly at: number; readonly data: T };

/**
 * Where a read tool's answer came from, kept in its result's details: `live` from the factory, `snapshot` with when
 * that part of the Snapshot was taken, or `none` when the factory couldn't be reached and the Snapshot has no such part.
 * `part` names what was read, such as "the factory's status" or "ticket geut/otto#7".
 */
export type ReadSource =
	| { readonly source: "live"; readonly part: string }
	| { readonly source: "snapshot"; readonly part: string; readonly at: number }
	| { readonly source: "none"; readonly part: string; readonly detail: string };

/** The `ReadSource` in a tool result's details, if it has one. */
export function readSource(details: unknown): ReadSource | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const { source, part, at, detail } = details as { source?: unknown; part?: unknown; at?: unknown; detail?: unknown };
	if (typeof part !== "string") return undefined;
	if (source === "live") return { source, part };
	if (source === "none") return { source, part, detail: typeof detail === "string" ? detail : "" };
	if (source === "snapshot" && typeof at === "number") return { source, part, at };
	return undefined;
}

/**
 * The label a reply gets when a read in it came from the Snapshot, or found none to answer from, whatever the model
 * wrote: which parts are from the Snapshot and how old each is, which parts the Snapshot doesn't have, and, when the
 * reply mixes them, which parts were read live. One line. Undefined when every read was live (or there were none): a
 * live reply has no label.
 */
export function snapshotLabel(sources: readonly ReadSource[], now: number): string | undefined {
	const stale = [
		...new Set(
			sources.flatMap((read) => (read.source === "snapshot" ? [`${read.part} as of ${asOfText(read.at, now)}`] : [])),
		),
	];
	const missing = [...new Set(sources.flatMap((read) => (read.source === "none" ? [read.part] : [])))];
	if (stale.length === 0 && missing.length === 0) return undefined;
	// Every live read counts, even one whose part shares a name with a Snapshot one: a live read is never hidden.
	const live = [...new Set(sources.flatMap((read) => (read.source === "live" ? [read.part] : [])))];
	const none =
		missing.length === 0
			? ""
			: `there is no Snapshot of ${missing.join(" or ")} yet, so Otto doesn't know ${missing.length === 1 ? "it" : "them"}`;
	if (live.length === 0) {
		if (stale.length === 0) return `[Not live: the factory can't be reached, and ${none}.]`;
		return (
			`[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (${stale.join("; ")}).` +
			`${none === "" ? "" : ` And ${none}.`}]`
		);
	}
	const read = `${live.join(" and ")} ${live.length === 1 ? "was" : "were"} read live. The factory couldn't be reached for the rest`;
	if (stale.length === 0) return `[Partly live: ${read}, and ${none}.]`;
	return (
		`[Partly live: ${read}, so it is from Otto's Snapshot, not live (${stale.join("; ")}).` +
		`${none === "" ? "" : ` And ${none}.`}]`
	);
}

/** Where the read tools' results in an entry came from: none for an entry that isn't a read tool's result. */
export function readSources(entry: EntryRecord): ReadSource[] {
	return (entry.model ?? []).flatMap((message) => {
		const source = message.role === "toolResult" ? readSource(message.details) : undefined;
		return source === undefined ? [] : [source];
	});
}

/**
 * A reply's text as the owner sees it, in `otto say` and in the TUI alike: with the Snapshot label first when a read
 * behind it came from the Snapshot (see {@link snapshotLabel}), else as the model wrote it. A reply whose every read
 * found the factory unreachable and no Snapshot has no factory state to tell: whatever the model wrote stands for state
 * nobody read, so the reply is the label and why each read failed, not the model's words, unless the reply is
 * `grounded` in facts it was given.
 */
export function labelled(
	text: string,
	sources: readonly ReadSource[],
	now: number,
	options: { grounded?: boolean } = {},
): string {
	const label = snapshotLabel(sources, now);
	if (label === undefined) return text;
	// A reply `grounded` in facts it was given (a judgment event's ticket) has something behind its words even when no
	// read found anything: it keeps them, under the label.
	if (!options.grounded && sources.every((read) => read.source === "none")) {
		return [label, ...new Set(sources.flatMap((read) => (read.source === "none" ? [read.detail] : [])))].join("\n");
	}
	return `${label}\n${text}`;
}

export type StatsWindow = { readonly from?: string; readonly to?: string };

export type SnapshotValue = {
	status: Stamped<StatusData> | null;
	/** The last stats read, with the window it was read for. */
	stats: (Stamped<StatsData> & { readonly window: StatsWindow }) | null;
	/** Ticket details, the most recently read first, at most {@link SNAPSHOT_TICKETS}. */
	tickets: Array<Stamped<TicketData>>;
	/**
	 * The last Factory view the bridge sent, and when it came (Otto's clock); `status` is refreshed from it. None in a
	 * Snapshot stored before views.
	 */
	view?: Stamped<FactoryView> & { readonly receivedAt: number };
	/** Whether the bridge has since tried to read a view and got none: `view` can't be taken for how the factory is now. */
	viewFailed?: boolean;
};

/** The Snapshot document. Small and bounded; every few changes it is stored whole. */
export const Snapshot = defineDoc<SnapshotValue & JsonObject>({
	kind: "otto.snapshot",
	version: 1,
	scope: "session",
	initial: () => ({ status: null, stats: null, tickets: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/**
 * Keep a ticket's details, replacing its older ones: the newest reads first, by when each was read (not when it
 * arrived), up to the bound. Details older than the ticket's details kept already, or than every one of a full
 * Snapshot, change nothing.
 */
export function withTicket(tickets: ReadonlyArray<Stamped<TicketData>>, ticket: Stamped<TicketData>) {
	const key = ticket.data.ticket.key;
	const known = tickets.find((other) => other.data.ticket.key === key);
	if (known !== undefined && known.at > ticket.at) return [...tickets];
	// Stable: of two reads at the same time, the one kept last comes first.
	return [ticket, ...tickets.filter((other) => other.data.ticket.key !== key)]
		.sort((a, b) => b.at - a.at)
		.slice(0, SNAPSHOT_TICKETS);
}

/**
 * Keep a Factory view, and the status it gives, stamped with when the bridge read it. Its clock may run ahead: never
 * newer than `now`. Neither goes over one read later (a view that came late, a status Otto read itself meanwhile).
 * Whether the view was kept.
 */
export function keepView(snapshot: SnapshotValue, view: FactoryView, now: number): boolean {
	const at = Math.min(view.readAt, now);
	if (snapshot.view !== undefined && snapshot.view.at > at) return false;
	snapshot.view = { at, receivedAt: now, data: view };
	snapshot.viewFailed = false;
	if (snapshot.status === null || snapshot.status.at <= at) snapshot.status = { at, data: viewStatus(view) };
	return true;
}

/** The details of the ticket named by its key or its `owner/repo#n` ref, if the Snapshot has them. */
export function findTicket(tickets: ReadonlyArray<Stamped<TicketData>>, name: string) {
	return tickets.find(({ data }) => data.ticket.key === name || data.ticket.displayRef === name);
}

/** A window bound as the factory read uses it: one UTC instant, however the date was spelled; else as it is. */
function bound(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const time = isoTime(value);
	return time === undefined ? value : new Date(time).toISOString();
}

/** Whether two stats windows read the same tickets: `2026-12-01` and `2026-12-01T00:00:00.000Z` are one bound. */
export const sameWindow = (a: StatsWindow, b: StatsWindow) =>
	bound(a.from) === bound(b.from) && bound(a.to) === bound(b.to);

export { ageText, asOfText } from "./age.ts";
