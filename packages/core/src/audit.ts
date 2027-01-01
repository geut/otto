// The audit log: one record per gated call (see `gate.ts`), kept for good. Each is a document of its own, linked to the
// one before it, so the log grows without any document growing.
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type DocumentReader,
	defineDoc,
	defineDocFamily,
	type JsonObject,
	LiveDoc,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";

/** What was decided about a call. `model` is the Second opinion's, `provider/model-id`; absent when none is set. */
export type AuditVerdict =
	/** It is being judged. */
	| { kind: "judging" }
	/** The call ended before there was a verdict: it was stopped, or the process was. Read, never stored (see `settled`). */
	| { kind: "interrupted" }
	| { kind: "agreed" | "disagreed"; reasoning: string; model: string }
	/** No Second opinion could be had, and why. */
	| { kind: "unavailable"; reasoning: string; model?: string }
	/**
	 * A factory action in a run that no line of the owner's asked for, `image` when it answers an image of theirs: the
	 * owner decides, and no Second opinion was asked for.
	 */
	| { kind: "unprompted"; image?: true }
	/** Its arguments weren't valid, so it was refused before anything judged it. */
	| { kind: "invalid"; reason: string }
	/** A hard limit refused it. */
	| { kind: "refused"; limit: string }
	/** The owner's go-ahead on the Needs you `needsYou` let it through. */
	| {
			kind: "owner_approved";
			needsYou: string;
			/** The record of the call that was sent to the owner as that Needs you. */
			asked?: string;
	  }
	/**
	 * The owner was already asked about this same call, as the Needs you `needsYou`, so it wasn't sent to them again:
	 * it was still open, or had this answer, or was dismissed without one; either stands for that call.
	 */
	| { kind: "already_asked"; needsYou: string; answer?: { option?: number; text: string }; dismissed?: true };

/** What happened next. */
export type AuditOutcome =
	/** It was let through, and hasn't ended. Stored for good when the process stopped meanwhile, then read as `unknown` (see `settled`). */
	| { kind: "running" }
	| { kind: "ran"; isError: boolean }
	/** It was let through, and stopped before it ended. */
	| { kind: "stopped" }
	| { kind: "not_run" }
	/** It was let through, and refused before it ran: by a hard limit it broke by then, by its tool (`NotStarted`), or by the bridge. */
	| { kind: "refused"; reason: string }
	/** It was let through, and nothing says whether it ran, and why not: no result came back, or it was cut off. */
	| { kind: "unknown"; reason: string }
	/** It didn't run, and was sent to the owner as this Needs you. */
	| {
			kind: "needs_you";
			id: string;
			/** The owner's answer, once given: an option (by its 1-based number) or their own words; cut when long. */
			answer?: { option?: number; text: string };
			/** The owner dismissed it without an answer: the call never ran. */
			dismissed?: true;
			/** The record of the later call that the owner's go-ahead let through. */
			ranAs?: string;
	  };

export type AuditRecord = {
	id: string;
	/** When it was decided, epoch milliseconds on the Harness clock. */
	at: number;
	tool: string;
	/** The arguments as JSON, without `why`; cut when long, and then it says so (see `cut`). */
	args: string;
	/** Otto's reason. */
	why: string;
	verdict: AuditVerdict;
	outcome: AuditOutcome;
	/** The record before this one. */
	previous: string | null;
};

const Entry = defineDocFamily<AuditRecord & JsonObject, (AuditRecord & JsonObject) | null>({
	kind: "otto.audit.record",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => {
		if (seed === null) throw new Error("no such audit record");
		return structuredClone(seed) as AuditRecord & JsonObject;
	},
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

const Head = defineDoc<{ latest: string | null; count: number }>({
	kind: "otto.audit",
	version: 1,
	scope: "session",
	initial: () => ({ latest: null, count: 0 }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** The ID of a call's record: one per tool task, so a call that runs again finds its own. */
export const auditId = (taskId: TaskId) => `a${taskId}`;

/** The most of a call's arguments, or of Otto's reason, a record keeps. */
export const AUDIT_TEXT_LIMIT = 4_000;

/** `text`, cut to `limit` characters when longer, and then saying so. */
export const cut = (text: string, limit: number) =>
	text.length <= limit ? text : `${text.slice(0, limit)}… [cut: the first ${limit} of ${text.length} characters]`;

/** Add a call's record in `tx`. */
export async function addRecord(tx: Tx, record: Omit<AuditRecord, "previous">): Promise<void> {
	const head = await tx.doc(Head);
	const kept: AuditRecord = {
		...record,
		args: cut(record.args, AUDIT_TEXT_LIMIT),
		why: cut(record.why, AUDIT_TEXT_LIMIT),
		previous: head.latest,
	};
	await tx.doc(Entry, record.id, kept as AuditRecord & JsonObject);
	head.latest = record.id;
	head.count += 1;
}

/** Change in `tx` the record `id`, which exists: its verdict, or what happened to its call. */
export async function updateRecord(
	tx: Tx,
	id: string,
	change: Partial<Pick<AuditRecord, "verdict" | "outcome">>,
): Promise<void> {
	Object.assign((await tx.doc(Entry, id, null)) as AuditRecord, change);
}

/** Note in `tx`, on the record `id` of a call sent to the owner, their answer, their dismissal, or the call that ran on it. */
export async function noteOnAsked(
	tx: Tx,
	id: string,
	note: Pick<Extract<AuditOutcome, { kind: "needs_you" }>, "answer" | "dismissed" | "ranAs">,
): Promise<void> {
	const { outcome } = (await tx.doc(Entry, id, null)) as AuditRecord;
	if (outcome.kind !== "needs_you") return;
	if (note.answer !== undefined) {
		outcome.answer = { ...note.answer, text: cut(note.answer.text, AUDIT_TEXT_LIMIT) };
	}
	if (note.dismissed) outcome.dismissed = true;
	if (note.ranAs !== undefined) outcome.ranAs = note.ranAs;
}

/** The record `id`, as committed; undefined when there is none. */
export const auditRecord = async (
	read: DocumentReader,
	id: string,
	context: Context,
): Promise<AuditRecord | undefined> => (await read.snapshot(Entry, id, context)) as AuditRecord | undefined;

/** The newest `limit` records, newest first; those older than the record `before`, when given. */
export async function auditRecords(
	read: DocumentReader,
	{ limit, before }: { limit: number; before?: string },
	context: Context,
): Promise<AuditRecord[]> {
	const records: AuditRecord[] = [];
	let next =
		before === undefined
			? (await read.snapshot(Head, context))?.latest
			: (await auditRecord(read, before, context))?.previous;
	while (records.length < limit && next !== undefined && next !== null) {
		const record = await auditRecord(read, next, context);
		if (record === undefined) break;
		records.push(record);
		next = record.previous;
	}
	return records;
}

/** Why a call let through whose end was never recorded has an unknown outcome. */
const CUT_OFF = "It was let through, and stopped or interrupted before its end was recorded, so it may have run.";

/**
 * `record` as the owner reads it: one whose call ended with no verdict says that was interrupted, and one let through
 * whose call ended without recording how says its outcome is unknown. A stopped call can't write so itself (its task
 * commits nothing more), and one cut off by a restart never runs again to do it, so it is told by the call no longer
 * being live in `conversation`.
 */
export async function settled(
	read: DocumentReader,
	record: AuditRecord,
	conversation: ConversationId,
	context: Context,
): Promise<AuditRecord> {
	const open = ({ verdict, outcome }: AuditRecord) => verdict.kind === "judging" || outcome.kind === "running";
	if (!open(record)) return record;
	const live = await read.snapshot(LiveDoc, conversation, context);
	const calls = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
	if (calls.some((call) => call.taskId !== undefined && auditId(call.taskId) === record.id && call.status !== "done"))
		return record;
	// Read again: it may have had its verdict, or recorded its end, since it was read.
	const now = (await auditRecord(read, record.id, context)) ?? record;
	if (now.verdict.kind === "judging") return { ...now, verdict: { kind: "interrupted" } };
	return open(now) ? { ...now, outcome: { kind: "unknown", reason: CUT_OFF } } : now;
}

/** An `/audit` line: list the newest records, show one, or one Otto can't read. Undefined for any other line. */
export type AuditCommand = { kind: "list" } | { kind: "show"; id: string } | { kind: "malformed" };

export function auditCommand(text: string): AuditCommand | undefined {
	const match = /^\/audit(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const argument = match[1]?.trim() ?? "";
	if (argument === "") return { kind: "list" };
	return /^a\d{1,16}$/.test(argument) ? { kind: "show", id: argument } : { kind: "malformed" };
}

/** How many records `/audit` lists. */
export const AUDIT_LIST_LIMIT = 20;
/** The most of the owner's own words a listed record shows. */
const LISTED_ANSWER_LIMIT = 80;

const USAGE =
	`Usage: /audit lists the newest ${AUDIT_LIST_LIMIT} records of the audit log; /audit <id> shows one in full, ` +
	"such as /audit a12.";

/** Model, tool and owner text, quoted on one line: a reader sees where it starts and ends, whatever it says. */
const quoted = (text: string) => JSON.stringify(text);

/** `at` as "2026-12-21 09:30:05 UTC". */
const timeText = (at: number) => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

const answerText = ({ option, text }: { option?: number; text: string }) =>
	option === undefined ? `in their own words, ${quoted(text)}` : `option ${option}, ${quoted(text)}`;

/** What became of a call whose Needs you was dismissed. */
const DISMISSED = "dismissed by the owner, so it never ran";

/** Why a factory action went to the owner with no Second opinion asked for. */
export const unpromptedWhy = ({ image }: Extract<AuditVerdict, { kind: "unprompted" }>) =>
	image ? "it came from an image or its caption" : "nobody asked for it";

/** A verdict in a few words. */
function verdictText(verdict: AuditVerdict): string {
	switch (verdict.kind) {
		case "judging":
			return "being judged";
		case "interrupted":
			return "interrupted before a verdict";
		case "agreed":
			return "Second opinion agreed";
		case "disagreed":
			return "Second opinion disagreed";
		case "unavailable":
			return "no Second opinion";
		case "unprompted":
			return `${unpromptedWhy(verdict)}, so the owner decides`;
		case "invalid":
			return "refused, as its arguments aren't valid";
		case "refused":
			return "refused by a hard limit";
		case "owner_approved":
			return `owner said go ahead (Needs you ${verdict.needsYou})`;
		case "already_asked":
			if (verdict.dismissed) return `already dismissed by the owner (Needs you ${verdict.needsYou})`;
			return verdict.answer === undefined
				? `already waiting on Needs you ${verdict.needsYou}`
				: `owner already answered (Needs you ${verdict.needsYou})`;
		default: {
			const _exhaustive: never = verdict;
			return _exhaustive;
		}
	}
}

/** An outcome in a few words, without its reason. */
function outcomeText(outcome: AuditOutcome): string {
	switch (outcome.kind) {
		case "running":
			return "running";
		case "ran":
			return outcome.isError ? "ran and failed" : "ran";
		case "stopped":
			return "stopped before it ended";
		case "not_run":
			return "not run";
		case "refused":
			return "refused before it ran";
		case "unknown":
			return "outcome unknown";
		case "needs_you": {
			const { id, answer, dismissed, ranAs } = outcome;
			const answered = dismissed
				? DISMISSED
				: answer === undefined
					? "not answered yet"
					: `answered ${answerText({ ...answer, text: cut(answer.text, LISTED_ANSWER_LIMIT) })}`;
			return `sent to the owner as Needs you ${id}, ${answered}${ranAs === undefined ? "" : `, then made again as ${ranAs}`}`;
		}
		default: {
			const _exhaustive: never = outcome;
			return _exhaustive;
		}
	}
}

/** The lines of a full record on what was decided, and by whom. */
function verdictLines(verdict: AuditVerdict): string[] {
	const lines = [`Verdict: ${verdictText(verdict)}`];
	switch (verdict.kind) {
		case "agreed":
		case "disagreed":
		case "unavailable":
			if (verdict.model !== undefined) lines.push(`Second opinion's model: ${verdict.model}`);
			lines.push(
				`${verdict.kind === "unavailable" ? "Why there is none" : "Its reasoning"}: ${quoted(verdict.reasoning)}`,
			);
			return lines;
		case "invalid":
			return [...lines, `What is wrong: ${quoted(verdict.reason)}`];
		case "refused":
			return [...lines, `Hard limit: ${quoted(verdict.limit)}`];
		case "owner_approved":
			return verdict.asked === undefined ? lines : [...lines, `First sent to the owner in: ${verdict.asked}`];
		case "already_asked":
			return verdict.answer === undefined ? lines : [...lines, `Owner's answer: ${answerText(verdict.answer)}`];
		default:
			return lines;
	}
}

/** The lines of a full record on what happened next. `ran` is the call that ran on the owner's go-ahead, if any. */
function outcomeLines(outcome: AuditOutcome, ran: AuditRecord | undefined): string[] {
	if (outcome.kind === "refused" || outcome.kind === "unknown") {
		return [`What happened next: ${outcomeText(outcome)}`, `Why: ${quoted(outcome.reason)}`];
	}
	if (outcome.kind !== "needs_you") return [`What happened next: ${outcomeText(outcome)}`];
	return [
		`What happened next: sent to the owner as Needs you ${outcome.id}`,
		`Owner's answer: ${outcome.dismissed ? `none, ${DISMISSED}` : outcome.answer === undefined ? "none yet" : answerText(outcome.answer)}`,
		...(ran === undefined
			? []
			: [`Later call on the go-ahead: ${ran.id}, ${timeText(ran.at)}, ${outcomeText(ran.outcome)}`]),
	];
}

/** The reply to an `/audit` line, read from committed documents, writing nothing. */
export async function auditReply(
	read: DocumentReader,
	command: AuditCommand,
	conversation: ConversationId,
	context: Context,
): Promise<string> {
	if (command.kind === "malformed") return USAGE;
	const settle = (record: AuditRecord) => settled(read, record, conversation, context);
	if (command.kind === "list") {
		const records = await Promise.all((await auditRecords(read, { limit: AUDIT_LIST_LIMIT }, context)).map(settle));
		if (records.length === 0) return "The audit log is empty: Otto has made no gated call yet.";
		// Read after the records, so it is never fewer than those listed.
		const count = (await read.snapshot(Head, context))?.count ?? records.length;
		return [
			`The audit log holds ${count} gated call${count === 1 ? "" : "s"}. ` +
				(count > records.length ? `The newest ${records.length}, newest first:` : "Newest first:"),
			...records.map(
				({ id, at, tool, verdict, outcome }) =>
					`${id}: ${timeText(at)}, ${tool}: ${verdictText(verdict)}; ${outcomeText(outcome)}`,
			),
			"See one in full with /audit <id>.",
		].join("\n");
	}
	const found = await auditRecord(read, command.id, context);
	if (found === undefined) return `No audit record ${command.id}. ${USAGE}`;
	const { id, at, tool, args, why, verdict, outcome } = await settle(found);
	const ranAs = outcome.kind === "needs_you" ? outcome.ranAs : undefined;
	const ran = ranAs === undefined ? undefined : await auditRecord(read, ranAs, context);
	return [
		`Audit record ${id}`,
		`Time: ${timeText(at)}`,
		`Tool: ${tool}`,
		`Arguments: ${quoted(args)}`,
		`Otto's reason: ${quoted(why)}`,
		...verdictLines(verdict),
		...outcomeLines(outcome, ran && (await settle(ran))),
	].join("\n");
}
