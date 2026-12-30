// The factory bridge's link to Otto: small JSON messages over one WebSocket (ADR-0001).
//
// The bridge keeps every `say` it has not had an answer to, and sends it again after each `welcome`. Otto submits a
// say under its `sayId`, so a say sent again finds the same submission and gets the same answer. Otto keeps nothing
// about says itself: the bridge's journal is what outlives a drop.
//
// Otto asks the bridge for a factory read by name (`read`), and the bridge answers with a `read_result`. The names are an
// allowlist the bridge keeps; there is no free-form path. The bridge's factory token never crosses the link.
//
// Otto asks the bridge to act (`run`: reply to a ticket, retry one, start one, run a command) as a parked call: Otto
// keeps the request until its `result` comes, sends it again after each `welcome`, and acknowledges the result (`ack`).
// The bridge runs a request ID at most once, and sends a kept result again when the request comes again. `cancel`
// tells it Otto no longer waits (a deadline passed, or the owner stopped the call).
//
// Otto's laptop tools reach a pi-env daemon the bridge starts, one per session: `env_open` starts it, `env_close` ends
// it, `env_log` carries its stderr and `env_end` says it ended (or never started). Its stdin and stdout cross as binary
// messages, the only ones on this link: the session's token (32 hex characters), then the bytes.
import {
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	unknown,
	unsafe,
} from "@earendil-works/pi-schema";

export const PROTOCOL_VERSION = 7;

/** The ID the bridge gives a say. Made only by {@link toSayId}, {@link newSayId} or a checked message. */
export type SayId = string & { readonly __brand: "SayId" };
/** A say ID on the wire. The compiled check verifies the string; the brand is the type it earns. */
export const SayId = unsafe<SayId>(str({ minLength: 1, maxLength: 128 }));
const sayId = compile(SayId);

export const isSayId = (value: unknown): value is SayId => sayId.check(value);

/** `value` as a say ID, or an error when it can't be one. */
export function toSayId(value: string): SayId {
	if (!isSayId(value)) throw new Error(`A say ID is 1 to 128 characters; got ${JSON.stringify(value)}`);
	return value;
}

export const newSayId = (): SayId => toSayId(crypto.randomUUID());

/** How one line said to Otto ended. `reason` is pi-durable's (`model_error`, `aborted`, ...). */
export const SayOutcome = union([
	obj({ kind: lit("answer"), text: str() }),
	obj({ kind: lit("unanswered"), reason: str(), detail: opt(str()) }),
]);
export type SayOutcome = Static<typeof SayOutcome>;

/** The ID Otto gives a read, echoed in its result. */
export const RequestId = str({ minLength: 1, maxLength: 128 });

/**
 * Why a read has no data. `refused`: the bridge won't make it (not on its allowlist, bad parameters, no token).
 * `factory_error`: the factory answered with an API problem (RFC 9457), of which only its `type` and `status` cross.
 */
export const ReadFailure = union([
	obj({ kind: lit("bridge_unreachable"), detail: opt(str()) }),
	obj({ kind: lit("factory_unreachable"), detail: opt(str()) }),
	obj({ kind: lit("factory_error"), type: str(), status: int() }),
	obj({ kind: lit("refused"), reason: str() }),
]);
export type ReadFailure = Static<typeof ReadFailure>;

export const ReadResult = union([
	obj({ ok: lit(true), data: unknown() }),
	obj({ ok: lit(false), failure: ReadFailure }),
]);
export type ReadResult = Static<typeof ReadResult>;

const ticketFields = {
	key: str(),
	displayRef: opt(str()),
	title: str(),
	stage: str(),
	status: str(),
	statusReason: nullable(str()),
	needsUser: bool(),
	progress: obj({ done: int(), total: int(), current: nullable(str()) }),
	updatedAt: str(),
};
/**
 * A ticket as the `status` read gives it: an allowlist of the factory's `TicketSummary`, and no structured local path.
 * `displayRef` is there only when it is an `owner/repo#n` ref. The free text (`title`, `statusReason`, the progress
 * label) is the factory's, untrusted, and may mention paths.
 */
export const TicketBrief = obj(ticketFields);
export type TicketBrief = Static<typeof TicketBrief>;

/**
 * A running agent as the `status` read gives it: an allowlist of the factory's `Agent` (no `sessionFile`, pane or
 * activity). `runId` is there only when it is an opaque ID, never a path.
 */
export const AgentBrief = obj({
	runId: opt(str()),
	ticket: str(),
	stage: str(),
	task: nullable(str()),
	model: str(),
	startedAt: nullable(str()),
});
export type AgentBrief = Static<typeof AgentBrief>;

/** The `status` read's data: the open tickets (`more` when the factory has more than one page) and running agents. */
export const StatusData = obj({ tickets: arr(TicketBrief), more: bool(), agents: arr(AgentBrief) });
export type StatusData = Static<typeof StatusData>;

/** An attention item on a ticket as the `ticket` read gives it: a question (or limit, or approval) for the owner. */
export const AttentionBrief = obj({ kind: str(), status: str(), question: str() });
export type AttentionBrief = Static<typeof AttentionBrief>;

/**
 * A run as the `ticket` read gives it: an allowlist of the factory's `Run` (no `sessionFile`, activity or outcome text).
 * `id` is there only when it is an opaque ID, never a path.
 */
export const RunBrief = obj({
	id: opt(str()),
	stage: str(),
	task: nullable(str()),
	status: str(),
	outcomeKind: str(),
	round: int(),
	startedAt: nullable(str()),
	endedAt: nullable(str()),
});
export type RunBrief = Static<typeof RunBrief>;

/**
 * The `ticket` read's data: the ticket (as in `status`), its attention items, and its latest runs, oldest first
 * (`moreRuns` when it has earlier ones not shown; `newerRuns` when the bridge stopped paging with newer ones unread, so
 * the runs shown are not the latest). The attention questions are the factory's text, untrusted.
 */
export const TicketData = obj({
	ticket: TicketBrief,
	attention: arr(AttentionBrief),
	runs: arr(RunBrief),
	moreRuns: bool(),
	newerRuns: bool(),
});
export type TicketData = Static<typeof TicketData>;

const statsFields = {
	started: int(),
	handedOff: int(),
	/** Merged over merged, abandoned and cancelled; null before any of those. */
	mergeRate: nullable(num()),
	costUsd: num(),
	neededAPerson: int(),
};
/** The `stats` read's data: the factory's totals for the tickets started in the window (all time by default). */
export const StatsData = obj(statsFields);
export type StatsData = Static<typeof StatsData>;

/**
 * A ticket as the `activity` read gives it: an allowlist of the factory's `TicketSummary`, with the same rules as
 * {@link TicketBrief}, plus how it ended. `pullRequest` is the pull request's state, null when it has none.
 */
export const ActivityTicket = obj({
	key: str(),
	displayRef: opt(str()),
	title: str(),
	stage: str(),
	status: str(),
	statusReason: nullable(str()),
	needsUser: bool(),
	updatedAt: str(),
	finishedAt: nullable(str()),
	pullRequest: nullable(oneOf(["open", "merged", "closed"])),
});
export type ActivityTicket = Static<typeof ActivityTicket>;

/** The factory's totals as the `activity` read gives them: the `stats` read's, and what grounds a proposal. */
export const ActivityStats = obj({
	...statsFields,
	outcomes: obj({ merged: int(), abandoned: int(), cancelled: int(), open: int(), unknown: int() }),
	interventions: obj({
		questions: int(),
		replies: int(),
		limitPauses: int(),
		stops: int(),
		manualRetries: int(),
		manualCompletes: int(),
	}),
	/** Median times in milliseconds, each null when no ticket has one yet. */
	medianMs: obj({
		lead: nullable(num()),
		factory: nullable(num()),
		waiting: nullable(num()),
		handoffToMerge: nullable(num()),
	}),
});
export type ActivityStats = Static<typeof ActivityStats>;

/**
 * The `activity` read's data: the tickets last updated at or after `since` and before `until` (when given), in any
 * status, newest first (`more` when the bridge's cap left some out), and the totals for the tickets *started* in the
 * same window, so the two needn't match.
 */
export const ActivityData = obj({ tickets: arr(ActivityTicket), more: bool(), stats: ActivityStats });
export type ActivityData = Static<typeof ActivityData>;

/** An ISO date (`2026-12-01`) or UTC date-time, as the factory takes it (a full UTC date-time), or undefined. */
export function isoTime(value: string): string | undefined {
	const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(\.\d{1,3})?Z)?$/.exec(value);
	if (match === null) return undefined;
	const time = `${match[1]}T${match[2] ?? "00:00:00"}${match[3] ?? ".000"}Z`;
	const parsed = new Date(time);
	// A day or time that doesn't exist (February 30th, 25:00) parses as another, or not at all.
	if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== time.slice(0, 19)) return undefined;
	return time;
}

/** The reads a bridge may be asked for. A name stays a string on the wire, so a bridge can refuse one it lacks. */
export const READ_NAMES = ["status", "ticket", "stats", "activity"] as const;
export const ReadName = oneOf(READ_NAMES);
export type ReadName = Static<typeof ReadName>;

/** What a judgment event asks of the owner: an agent's question, a failure, a limit reached, or a handoff. */
export const JUDGMENT_KINDS = ["question", "failure", "limit", "handoff"] as const;
export const JudgmentKind = oneOf(JUDGMENT_KINDS);
export type JudgmentKind = Static<typeof JudgmentKind>;

/**
 * What makes a ticket's state one judgment, as the bridge tells it: the SHA-256, in hex, of the judgment's identity. A
 * judgment event and an item of the Factory view on the same ticket state carry the same one. The identity itself, built
 * from what the factory answered, stays on the bridge.
 */
export const Fingerprint = str({ pattern: "^[0-9a-f]{64}$" });

/** A link the factory gave: only an `https:` URL, whole. */
export const HttpsUrl = str({ pattern: "^https://", maxLength: 2048 });

/**
 * What a ticket in the Factory view waits on the owner for: its judgment's kind and fingerprint, and the open attention
 * item's question (the factory's text, untrusted), null when the ticket's status alone asks.
 */
export const ViewItem = obj({ kind: JudgmentKind, identity: Fingerprint, question: nullable(str()) });
export type ViewItem = Static<typeof ViewItem>;

/**
 * An open ticket in the Factory view: a {@link TicketBrief}, its links, and what it waits on the owner for. `waiting` is
 * null when it waits on nothing, and `unknown` when the bridge's cap on ticket details left it unread: nothing may be
 * concluded about its items then.
 */
export const ViewTicket = obj({
	...ticketFields,
	/** The ticket's issue. */
	issue: opt(HttpsUrl),
	/** Its pull request. */
	pullRequest: opt(HttpsUrl),
	waiting: nullable(union([ViewItem, lit("unknown")])),
});
export type ViewTicket = Static<typeof ViewTicket>;

/**
 * The factory as one complete, coherent read found it: every open ticket and running agent. `readAt` (epoch
 * milliseconds, the bridge's clock) is the moment the read shows the factory at. `everyMs` is how often the bridge reads
 * one at least, while linked: a view much older than that is out of date.
 */
export const FactoryView = obj({
	readAt: int({ minimum: 0 }),
	everyMs: opt(int({ minimum: 1 })),
	tickets: arr(ViewTicket),
	agents: arr(AgentBrief),
});
export type FactoryView = Static<typeof FactoryView>;

/** A Factory view as the `status` read's data: every open ticket, so never `more`. */
export const viewStatus = ({ tickets, agents }: FactoryView): StatusData => ({
	tickets: tickets.map(({ issue: _issue, pullRequest: _pullRequest, waiting: _waiting, ...brief }) => brief),
	more: false,
	agents,
});

/**
 * A judgment event as the bridge sends it: the event stream's revision (its identity: Otto admits it once by it), the
 * ticket's key, what happened and its fingerprint, the ticket as the bridge read it to judge it (the `ticket` read's
 * projection), and when it read it (epoch milliseconds): an event delivered hours later is as old as that read.
 */
const judgmentFields = {
	revision: int({ minimum: 0 }),
	ticket: str({ minLength: 1 }),
	kind: JudgmentKind,
	identity: Fingerprint,
	data: TicketData,
	readAt: int({ minimum: 0 }),
	/** When the factory answered that read (`readAt` is when it was asked): what it shows is from between the two. No
	 * {@link FactoryView}'s `readAt` is in between: the bridge reads again when one is, so `readAt` alone orders them. */
	answeredAt: opt(int({ minimum: 0 })),
	/** A new read of an already reported fingerprint; refresh its evidence without reopening it. */
	confirmation: opt(lit(true)),
	/** The ticket's links, as in {@link ViewTicket}. */
	issue: opt(HttpsUrl),
	pullRequest: opt(HttpsUrl),
};
export const JudgmentEvent = obj(judgmentFields);
export type JudgmentEvent = Static<typeof JudgmentEvent>;
const judgmentEvent = compile(JudgmentEvent);

export const isJudgmentEvent = (value: unknown): value is JudgmentEvent => judgmentEvent.check(value);

/** What Otto may ask the bridge to run. An action stays a string on the wire, so a bridge can refuse one it lacks. */
export const RUN_ACTIONS = ["factory_reply", "factory_retry", "factory_start", "command"] as const;
export const RunAction = oneOf(RUN_ACTIONS);
export type RunAction = Static<typeof RunAction>;

/** What the factory answers an accepted command: what it did (for people), the event revision, and the ticket's key. */
export const CommandAccepted = obj({ message: str(), revision: int({ minimum: 0 }), ticket: str() });
export type CommandAccepted = Static<typeof CommandAccepted>;

/** How a `command` run ended: its exit code and the tail of its output. */
export const CommandOutput = obj({ exitCode: int(), output: str() });
export type CommandOutput = Static<typeof CommandOutput>;

/**
 * Why a run has no data. `factory_error`, `factory_unreachable` and `refused` mean what they mean for a read.
 * `interrupted`: the bridge lost the run midway (it restarted while a command ran), so its outcome is unknown.
 */
export const RunFailure = union([
	obj({ kind: lit("factory_unreachable"), detail: opt(str()) }),
	obj({ kind: lit("factory_error"), type: str(), status: int() }),
	obj({ kind: lit("refused"), reason: str() }),
	obj({ kind: lit("interrupted"), detail: opt(str()) }),
]);
export type RunFailure = Static<typeof RunFailure>;

/** A run's result: the factory's acceptance of a factory action, a command's output, or why there is none. */
export const RunResult = union([
	obj({ ok: lit(true), data: union([CommandAccepted, CommandOutput]) }),
	obj({ ok: lit(false), failure: RunFailure }),
]);
export type RunResult = Static<typeof RunResult>;

/**
 * What Otto acknowledges a `result` with: the signal's outcome for its parked call (`delivered`; `duplicate`, a result
 * already taken; `closed`, the call ended first; `invalid`; `not_found`), or `unknown_request` when Otto waits on no
 * such request (it was taken, its deadline passed, or it was stopped). Every one is final: the bridge may forget it.
 */
export const ACK_OUTCOMES = ["delivered", "duplicate", "invalid", "closed", "not_found", "unknown_request"] as const;
export const AckOutcome = oneOf(ACK_OUTCOMES);
export type AckOutcome = Static<typeof AckOutcome>;

/** A laptop session's token, as pi-env makes it. The bridge passes it to its daemon, so nothing else gets through. */
const EnvToken = str({ pattern: "^[0-9a-f]{32}$" });
const envToken = compile(EnvToken);
const ENV_TOKEN_BYTES = 32;

const Hello = obj({ type: lit("hello"), protocol: int() });
/** A judgment event, sent once it is recorded and again after each welcome until Otto acknowledges it. */
const Judgment = obj({ type: lit("judgment"), ...judgmentFields });
const Say = obj({ type: lit("say"), sayId: SayId, text: str({ minLength: 1 }) });
const ReadResultMessage = obj({ type: lit("read_result"), requestId: RequestId, result: ReadResult });
/**
 * The Factory view, sent after each welcome, once the event stream reconnects, after routine events (batched) and on a
 * backstop timer. Only a complete, coherent read is sent. Otto writes it into its Snapshot, with no model run and no
 * answer.
 */
const View = obj({ type: lit("view"), view: FactoryView });
/**
 * The bridge tried to read a view, with its retries, and got none that is whole and coherent. Otto keeps the view it
 * has, no longer as a live one, until the next view. Why isn't said: `otto status` tells it on the laptop.
 */
const ViewFailed = obj({ type: lit("view_failed") });
/**
 * Whether the bridge reaches the factory now, as its reads and its follower of the event stream last found it: sent
 * after each welcome and whenever that changes. Otto keeps the latest with the bridge's socket.
 */
const FactoryReach = obj({ type: lit("factory_reach"), reachable: bool() });
/** The result of a run Otto asked for: sent once it is known, and again when the run is sent again, until acknowledged. */
const ResultMessage = obj({ type: lit("result"), requestId: RequestId, result: RunResult });

/** The directory `otto link` runs in, where Otto's laptop tools work: sent after each welcome. */
const Project = obj({ type: lit("project"), cwd: str({ minLength: 1, maxLength: 4096 }) });
/** What a session's daemon wrote to its stderr. */
const EnvLog = obj({ type: lit("env_log"), token: EnvToken, text: str() });
/** A session is over: its daemon exited, or never started. */
const EnvEnd = obj({ type: lit("env_end"), token: EnvToken, reason: str() });

const Welcome = obj({ type: lit("welcome"), protocol: int() });
const Answer = obj({ type: lit("answer"), sayId: SayId, text: str() });
/** The say ended without an answer, for good. */
const Unanswered = obj({ type: lit("unanswered"), sayId: SayId, reason: str(), detail: opt(str()) });
/** A message Otto could not take, such as another protocol version. */
const Refused = obj({ type: lit("refused"), reason: str() });
/**
 * Ask the bridge for a factory read. The wire checks only the envelope (a request ID to answer to): the read's name and
 * `params` are the bridge's to judge, so a name it lacks or parameters it won't take get a `refused` result, not silence.
 */
const Read = obj({ type: lit("read"), requestId: RequestId, read: str(), params: opt(unknown()) });

/** Otto admitted the judgment event at this revision durably: the bridge may forget it. */
const Judged = obj({ type: lit("judged"), revision: int({ minimum: 0 }) });

/**
 * Ask the bridge to run `action` once, under `requestId`, and send its `result`. Sent again with the same request ID
 * after each welcome until the result comes. `deadline` (epoch milliseconds) is when Otto stops waiting: the bridge
 * stops a command then, in case the `cancel` never comes. As for a read, the wire checks the envelope: the action and
 * its `params` are the bridge's to judge, so one it lacks gets a `refused` result.
 */
const Run = obj({
	type: lit("run"),
	requestId: RequestId,
	action: str(),
	params: unknown(),
	deadline: int({ minimum: 0 }),
});
export type RunMessage = Static<typeof Run>;
/** Otto took the result of `requestId` (or knows no such request): the bridge may forget it. */
const Ack = obj({ type: lit("ack"), requestId: RequestId, outcome: AckOutcome });
/** Otto no longer waits on `requestId`: its deadline passed, or the owner stopped the call. */
const Cancel = obj({ type: lit("cancel"), requestId: RequestId });
export type CancelMessage = Static<typeof Cancel>;

/** Start a daemon serving `token`, in the bridge's directory. */
const EnvOpen = obj({ type: lit("env_open"), token: EnvToken });
/** End that session's daemon, and with it every command it runs. */
const EnvClose = obj({ type: lit("env_close"), token: EnvToken });

export const BridgeMessage = union([
	Hello,
	Say,
	ReadResultMessage,
	Judgment,
	View,
	ViewFailed,
	FactoryReach,
	ResultMessage,
	Project,
	EnvLog,
	EnvEnd,
]);
export type BridgeMessage = Static<typeof BridgeMessage>;
export const OttoMessage = union([
	Welcome,
	Answer,
	Unanswered,
	Refused,
	Read,
	Judged,
	Run,
	Ack,
	Cancel,
	EnvOpen,
	EnvClose,
]);
export type OttoMessage = Static<typeof OttoMessage>;

const bridgeMessage = compile(BridgeMessage);
const ottoMessage = compile(OttoMessage);

/** Parse JSON text and check it: the value, or undefined when it is not JSON or fails `check`. */
export function parseJson<T>(raw: string | ArrayBuffer, check: (value: unknown) => value is T): T | undefined {
	try {
		const value: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
		return check(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A message from the bridge, or undefined when it is not one. */
export const parseBridgeMessage = (raw: string | ArrayBuffer) => parseJson(raw, bridgeMessage.check);
/** A message from Otto, or undefined when it is not one. */
export const parseOttoMessage = (raw: string | ArrayBuffer) => parseJson(raw, ottoMessage.check);

export const encode = (message: BridgeMessage | OttoMessage): string => JSON.stringify(message);

/** A session's bytes as one binary message: its token, then the bytes. */
export function envFrame(token: string, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const frame = new Uint8Array(ENV_TOKEN_BYTES + bytes.byteLength);
	frame.set(new TextEncoder().encode(token), 0);
	frame.set(bytes, ENV_TOKEN_BYTES);
	return frame;
}

/** A binary message as its session's token and bytes, or undefined when it doesn't start with a token. */
export function parseEnvFrame(raw: ArrayBuffer): { token: string; bytes: Uint8Array } | undefined {
	const token = new TextDecoder().decode(raw.slice(0, ENV_TOKEN_BYTES));
	return envToken.check(token) ? { token, bytes: new Uint8Array(raw, ENV_TOKEN_BYTES) } : undefined;
}

/** Whether a bridge's message belongs to a laptop session: its daemon's bytes, log or end. */
export function isSessionMessage(raw: string | ArrayBuffer): boolean {
	if (typeof raw !== "string") return true;
	const type = parseBridgeMessage(raw)?.type;
	return type === "env_log" || type === "env_end";
}

/** The outcome as Otto's message for it. */
export function outcomeMessage({ sayId, outcome }: { sayId: SayId; outcome: SayOutcome }): OttoMessage {
	switch (outcome.kind) {
		case "answer":
			return { type: "answer", sayId, text: outcome.text };
		case "unanswered":
			return { type: "unanswered", sayId, reason: outcome.reason, ...detailOf(outcome) };
		default: {
			const _exhaustive: never = outcome;
			return _exhaustive;
		}
	}
}

/** Otto's answer or unanswered message as the outcome it reports. */
export function messageOutcome(message: Extract<OttoMessage, { sayId: SayId }>): SayOutcome {
	switch (message.type) {
		case "answer":
			return { kind: "answer", text: message.text };
		case "unanswered":
			return { kind: "unanswered", reason: message.reason, ...detailOf(message) };
		default: {
			const _exhaustive: never = message;
			return _exhaustive;
		}
	}
}

const detailOf = ({ detail }: { detail?: string }) => (detail === undefined ? {} : { detail });
