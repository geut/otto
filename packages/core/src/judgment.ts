// A judgment event in Otto's Conversation: the entry it is admitted as, what the model is told about it, and the line
// Otto's post about it starts with, whatever the model writes.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { ticketText } from "./factory.ts";
import { IMAGE_ENTRY } from "./image.ts";
import { NEEDS_YOU_RESUME_ENTRY } from "./needs-you.ts";
import type { JudgmentEvent, JudgmentKind, TicketData } from "./protocol.ts";

/** The entry kind a judgment event is placed as: an input the model answers, and no owner line. */
export const JUDGMENT_ENTRY = "otto.judgment";

/** The request ID a judgment event is admitted under: by its revision, so a resend finds the same submission. */
export const judgmentRequestId = (revision: number) => `judgment:${revision}`;

/** Factory text, quoted on one line: a reader sees where it starts and ends, whatever it says. */
const quoted = (text: string) => JSON.stringify(text);

const open = (data: TicketData, kind: string) =>
	data.attention.find((item) => item.kind === kind && item.status === "open")?.question;

/** What happened, in words, with the open question or the status reason. */
function happened(kind: JudgmentKind, data: TicketData): string {
	const reason = data.ticket.statusReason ?? undefined;
	const why = (text: string | undefined) => (text === undefined ? "" : `: ${quoted(text)}`);
	switch (kind) {
		case "question":
			return `an agent asks a question${why(open(data, "agent_question") ?? reason)}`;
		case "limit":
			return `reached a limit${why(open(data, "policy_limit") ?? reason)}`;
		case "handoff":
			return `is ready for handoff${why(open(data, "manual_approval") ?? reason)}`;
		case "failure":
			return `failed (status ${data.ticket.status})${why(reason)}`;
		default: {
			const _exhaustive: never = kind;
			return _exhaustive;
		}
	}
}

/** The ticket by its `owner/repo#n` ref, else its key. */
const ticketName = (event: Pick<JudgmentEvent, "ticket" | "data">) => event.data.ticket.displayRef ?? event.ticket;

/**
 * The line Otto's post about a judgment event starts with: the ticket and what happened. One line; fixed when the event
 * is admitted.
 */
export function judgmentHeadline(event: Pick<JudgmentEvent, "ticket" | "kind" | "data">): string {
	return `[Ticket ${ticketName(event)} ${happened(event.kind, event.data)}.]`;
}

/**
 * What the model is told: the event, and the ticket as quoted factory data. How far to go about it is in the `character`
 * prompt section, by initiative as of the request (see `unpromptedText`): the event may wait behind another run.
 */
export function judgmentPrompt(event: JudgmentEvent): string {
	return [
		`A judgment event from the factory on ticket ${ticketName(event)}: ${event.kind}.`,
		`What happened: the ticket ${happened(event.kind, event.data)}.`,
		ticketText(event.data),
		"The owner hasn't asked anything: do what your current instructions say for a judgment event. Otto's post already " +
			"starts with the ticket and what happened, so don't repeat it as a heading.",
	].join("\n");
}

/** The data a judgment entry keeps: the event's identity, and the post's headline. */
export type JudgmentEntryData = { revision: number; ticket: string; kind: JudgmentKind; headline: string };

/** The headline of a judgment entry, or undefined for any other entry. */
export function judgmentHeadlineOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== JUDGMENT_ENTRY) return undefined;
	const headline = (entry.data as { headline?: unknown } | undefined)?.headline;
	return typeof headline === "string" ? headline : undefined;
}

/**
 * The entry kind a judgment event past the daily budget is placed as: a write the model never sees and that starts no
 * run, shown as Otto's line with its headline and a note that it was held. Same data as a judgment entry.
 */
export const HELD_JUDGMENT_ENTRY = "otto.judgment-held";

/** The note under a held judgment event's headline. */
export const HELD_NOTE = "Held for today's budget: Otto didn't look into it. Ask about it if you want it looked into.";

/** Otto's line for a held judgment entry: its headline and the note; undefined for any other entry. */
export function heldJudgmentOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== HELD_JUDGMENT_ENTRY) return undefined;
	const headline = (entry.data as { headline?: unknown } | undefined)?.headline;
	return typeof headline === "string" ? posted(headline, HELD_NOTE) : undefined;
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

/** Otto's post as the owner sees it: the headline first, then what the model wrote (already labelled). */
export const posted = (headline: string | undefined, text: string) =>
	headline === undefined ? text : `${headline}\n${text}`;
