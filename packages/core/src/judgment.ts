// A judgment event in Otto's Conversation: the entry it is admitted as, what the model is told about it, and the line
// Otto's post about it starts with, whatever the model writes.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { ticketText } from "./factory.ts";
import { IMAGE_ENTRY } from "./image.ts";
import { NEEDS_YOU_RESUME_ENTRY } from "./needs-you.ts";
import type { JudgmentEvent, JudgmentKind, TicketBrief, TicketData } from "./protocol.ts";

/** The entry kind a judgment event is placed as: an input the model answers, and no owner line. */
export const JUDGMENT_ENTRY = "otto.judgment";

/** The request ID a judgment event is admitted under: by its revision, so a resend finds the same submission. */
export const judgmentRequestId = (revision: number) => `judgment:${revision}`;

/** Factory text, quoted on one line: a reader sees where it starts and ends, whatever it says. */
const quoted = (text: string) => JSON.stringify(text);

/** The most of a question or a reason a headline quotes. */
const WHY_LIMIT = 500;
const clipped = (text: string) => (text.length > WHY_LIMIT ? `${text.slice(0, WHY_LIMIT)}…` : text);

/** The attention item that asks for each kind of judgment; a failure is told by the ticket's status alone. */
const ASKED_BY: Readonly<Record<JudgmentKind, string | undefined>> = {
	question: "agent_question",
	limit: "policy_limit",
	handoff: "manual_approval",
	failure: undefined,
};

/** The question of the open attention item that asks for this kind of judgment, if one does. */
export const openQuestion = (kind: JudgmentKind, data: TicketData) =>
	data.attention.find((item) => item.kind === ASKED_BY[kind] && item.status === "open")?.question;

type Stopped = Pick<TicketBrief, "status" | "statusReason">;

/** What each kind's words start with, which tell a headline's kind. */
const HAPPENED: Readonly<Record<JudgmentKind, string>> = {
	question: "an agent asks a question",
	limit: "reached a limit",
	handoff: "is ready for handoff",
	failure: "failed (status ",
};

/** The ticket's name and the kind in a headline that {@link headlineFor} made; undefined for any other line. */
export function headlineParts(line: string): { name: string; kind: JudgmentKind } | undefined {
	const [, name, rest] = /^\[Ticket (\S+) (.*)$/.exec(line) ?? [];
	const kind = (Object.keys(HAPPENED) as JudgmentKind[]).find((one) => rest?.startsWith(HAPPENED[one]));
	return name === undefined || kind === undefined ? undefined : { name, kind };
}

/** What happened, in words, with the open question or the status reason. */
export function happened(kind: JudgmentKind, ticket: Stopped, question: string | undefined): string {
	const text = question ?? ticket.statusReason ?? undefined;
	const why = text === undefined ? "" : `: ${quoted(clipped(text))}`;
	return `${HAPPENED[kind]}${kind === "failure" ? `${ticket.status})` : ""}${why}`;
}

const happenedIn = ({ kind, data }: Pick<JudgmentEvent, "kind" | "data">) =>
	happened(kind, data.ticket, openQuestion(kind, data));

/** The ticket by its `owner/repo#n` ref, else its key. */
const ticketName = (event: Pick<JudgmentEvent, "ticket" | "data">) => event.data.ticket.displayRef ?? event.ticket;

/**
 * The line Otto's post about a judgment event starts with: the ticket and what happened. One line; fixed when the event
 * is admitted.
 */
export function judgmentHeadline(event: Pick<JudgmentEvent, "ticket" | "kind" | "data">): string {
	return headlineFor(ticketName(event), event.kind, event.data.ticket, openQuestion(event.kind, event.data));
}

/** The same line, from what a judgment event or a Factory view says of the ticket. */
export const headlineFor = (name: string, kind: JudgmentKind, ticket: Stopped, question: string | undefined) =>
	`[Ticket ${name} ${happened(kind, ticket, question)}.]`;

/** What happened, from a headline that {@link headlineFor} made for `name`. */
export const happenedOf = ({ name, headline }: { readonly name: string; readonly headline: string }) =>
	headline.slice(`[Ticket ${name} `.length, -".]".length);

/**
 * What the model is told: the event, and the ticket as quoted factory data. How far to go about it is in the `character`
 * prompt section, by initiative as of the request (see `unpromptedText`): the event may wait behind another run.
 */
export function judgmentPrompt(event: JudgmentEvent): string {
	return [
		`A judgment event from the factory on ticket ${ticketName(event)}: ${event.kind}.`,
		`What happened: the ticket ${happenedIn(event)}.`,
		ticketText(event.data),
		"The owner hasn't asked anything: do what your current instructions say for a judgment event. Otto's post already " +
			"starts with the ticket and what happened, so don't repeat it as a heading.",
	].join("\n");
}

/**
 * The data a judgment entry keeps: the event's identity, the post's headline, and what ends the post (the next step and
 * the link, see `awareness.ts`; none in an entry kept before there was one).
 */
export type JudgmentEntryData = {
	revision: number;
	ticket: string;
	kind: JudgmentKind;
	headline: string;
	footer?: string;
};

/** What ends the post of a judgment entry, held or not; undefined for any other entry, or with nothing to add. */
export function judgmentFooterOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== JUDGMENT_ENTRY && entry.kind !== HELD_JUDGMENT_ENTRY) return undefined;
	const footer = (entry.data as { footer?: unknown } | undefined)?.footer;
	return typeof footer === "string" && footer !== "" ? footer : undefined;
}

/** The headline of a judgment entry, or undefined for any other entry. */
export function judgmentHeadlineOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== JUDGMENT_ENTRY) return undefined;
	const headline = (entry.data as { headline?: unknown } | undefined)?.headline;
	return typeof headline === "string" ? headline : undefined;
}

/**
 * The entry kind a judgment event past the daily budget is placed as: a write the model never sees and that starts no
 * run, shown as Otto's line with its headline and a note that it was held. Same data as a judgment entry, and `at`.
 */
export const HELD_JUDGMENT_ENTRY = "otto.judgment-held";
/** `at`: when it was written (the Harness clock), as no message says it; absent in an entry kept before it was. */
export type HeldJudgmentEntryData = JudgmentEntryData & { at?: number };

/** The note under a held judgment event's headline. */
export const HELD_NOTE = "Held for today's budget: Otto didn't look into it. Ask about it if you want it looked into.";

/** Otto's line for a held judgment entry: its headline, the note, and its next step and link; undefined for any other entry. */
export function heldJudgmentOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== HELD_JUDGMENT_ENTRY) return undefined;
	const headline = (entry.data as { headline?: unknown } | undefined)?.headline;
	return typeof headline === "string" ? posted(headline, HELD_NOTE, judgmentFooterOf(entry)) : undefined;
}

/**
 * The entry kind of the input that asks the model for a Digest's proposal (see `digest.ts`): no line of the owner's, and
 * nothing the model writes in its run is shown. The Digest shows the proposal the run records.
 */
export const DIGEST_RUN_ENTRY = "otto.digest-run";

/** Whether an entry starts a run: the owner's line, an image of theirs, a judgment event, a Digest, or the owner's answer to a Needs you. */
export const isInputEntry = (entry: EntryRecord) =>
	entry.kind === "pi.user" ||
	entry.kind === IMAGE_ENTRY ||
	entry.kind === JUDGMENT_ENTRY ||
	entry.kind === DIGEST_RUN_ENTRY ||
	entry.kind === NEEDS_YOU_RESUME_ENTRY;

/** Otto's post as the owner sees it: the headline first, then what the model wrote (already labelled), then the footer. */
export const posted = (headline: string | undefined, text: string | undefined, footer?: string) =>
	[headline, text, footer].filter((part) => part !== undefined).join("\n");
