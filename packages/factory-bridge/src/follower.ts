// The bridge follows the factory's event stream (`GET /v1/events`) while `otto link` runs, and picks out the judgment
// events: a ticket that waits on the owner's answer, hit a limit, failed, or is ready for handoff. It refetches the
// ticket for each event that names one and judges it on the ticket as it is now. Nothing here sends to Otto.
//
// Misses none, repeats none: the revision on disk advances only once its event is handled (judged routine, or its
// judgment written), and a stream that drops, stalls or comes back after a restart resumes after it.
import { compile, nullable, obj, str } from "@earendil-works/pi-schema";
import { type JudgmentEvent, parseJson, type TicketData } from "@otto/core/protocol";
import { type EventState, EventStateError, type JudgmentKind } from "./event-state.ts";
import type { AttentionState, Factory } from "./factory.ts";
import { failureText } from "./failure.ts";
import { redactStrings } from "./redact.ts";
import { SseParser } from "./sse.ts";

/**
 * `following`: the stream is open. `connecting`: opening it for the first time. `reconnecting`: after a drop, a stall,
 * a factory that is down or a ticket that couldn't be read. `no_token`: no factory token, so nothing is followed.
 */
export type FollowStatus = "stopped" | "connecting" | "following" | "reconnecting" | "no_token";

/** The factory's `EventPayload`: an event whose data is anything else is ignored. */
const EventPayload = compile(
	obj({
		actor: nullable(obj({ client: str(), onBehalfOf: nullable(str()) }, { open: true })),
		card: nullable(str()),
		run: nullable(str()),
		task: nullable(str()),
		ticket: nullable(str()),
	}),
);

/** A revision as the stream gives it: a non-negative safe integer, in decimal. */
const REVISION = /^(?:0|[1-9][0-9]{0,15})$/;
const revisionOf = (text: string | undefined): number | undefined => {
	if (text === undefined || !REVISION.test(text)) return undefined;
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : undefined;
};

/** What a ticket's current state asks of the owner, if anything, and what makes this state one judgment. */
export type Judgment = { readonly kind: JudgmentKind; readonly identity: string };

/** The attention item that, while open, makes each kind of judgment; a failure is told by the ticket's status alone. */
export const ASKED_BY = {
	question: "agent_question",
	limit: "policy_limit",
	handoff: "manual_approval",
	failure: undefined,
} as const satisfies Record<JudgmentKind, string | undefined>;

const FAILED = new Set(["failed", "resume_failed", "paused"]);

/**
 * Judge a ticket by its current state. An open agent question is a question, an open policy limit a limit, a ticket
 * ready for handoff (or with an open manual approval) a handoff, and a failed, resume-failed or paused ticket a
 * failure; anything else is routine (undefined). The identity is the ticket key, the kind, and the open attention
 * item's ID, else the status and the ticket's `updatedAt`: a later event on the same state finds the same identity.
 */
export function judge(state: {
	readonly data: { readonly ticket: Pick<TicketData["ticket"], "key" | "status" | "updatedAt"> };
	readonly attention: readonly AttentionState[];
}): Judgment | undefined {
	const { ticket } = state.data;
	const open = (kind: string) => state.attention.find((item) => item.kind === kind && item.status === "open");
	const byState = `${ticket.status}@${ticket.updatedAt}`;
	const made = (kind: JudgmentKind, item?: { id: string | undefined }): Judgment => ({
		kind,
		identity: `${ticket.key} ${kind} ${item?.id === undefined ? byState : `attention:${item.id}`}`,
	});
	const question = open(ASKED_BY.question);
	if (question !== undefined) return made("question", question);
	const limit = open(ASKED_BY.limit);
	if (limit !== undefined) return made("limit", limit);
	const approval = open(ASKED_BY.handoff);
	if (approval !== undefined) return made("handoff", approval);
	if (ticket.status === "ready_for_handoff") return made("handoff");
	if (FAILED.has(ticket.status)) return made("failure");
	return undefined;
}

export type FollowerOptions = {
	readonly factory: Factory;
	readonly state: EventState;
	readonly log?: (line: string) => void;
	/**
	 * Scrubs secrets from one string: applied to every string of a ticket before it is kept. Defaults to the factory's
	 * own redaction (its token).
	 */
	readonly redact?: (text: string) => string;
	/**
	 * A stream silent for this long is dead (the factory sends a comment every 15 s). Opening it may take as long.
	 */
	readonly silenceMs?: number;
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
	/** Each judgment event once it is kept. */
	readonly onJudgment?: (judgment: JudgmentEvent) => void;
	/** Each routine event once it is handled: an event that names no ticket, or one whose ticket asks nothing. */
	readonly onRoutine?: () => void;
	/** The stream is open again after trouble: events may have been missed on the way, or none may follow. */
	readonly onReopened?: () => void;
};

/**
 * Why the stream is given up on, to reconnect from the last revision handled. `progressed` when the stream was fine
 * until then (it stalled), so the next try comes soon; not when the same event will fail again (a ticket that
 * couldn't be read), so the tries back off.
 */
class Reconnect extends Error {
	readonly progressed: boolean;

	constructor(message: string, progressed: boolean) {
		super(message);
		this.progressed = progressed;
	}
}

/** Follows the factory's event stream into an {@link EventState}, reconnecting until stopped. */
export class EventFollower {
	readonly #factory: Factory;
	readonly #state: EventState;
	readonly #log: (line: string) => void;
	readonly #redact: (text: string) => string;
	readonly #silenceMs: number;
	readonly #retryMinMs: number;
	readonly #retryMaxMs: number;
	readonly #onJudgment: FollowerOptions["onJudgment"];
	readonly #onRoutine: () => void;
	readonly #onReopened: () => void;
	#status: FollowStatus = "stopped";
	#stopped = new AbortController();
	#running: Promise<void> | undefined;
	/** What was last said of trouble, so an outage is reported once, not on every retry. */
	#lastTrouble: string | undefined;

	constructor(options: FollowerOptions) {
		this.#factory = options.factory;
		this.#state = options.state;
		this.#log = options.log ?? (() => {});
		this.#redact = options.redact ?? options.factory.redact;
		this.#silenceMs = options.silenceMs ?? 45_000;
		this.#retryMinMs = options.retryMinMs ?? 1_000;
		this.#retryMaxMs = options.retryMaxMs ?? 30_000;
		this.#onJudgment = options.onJudgment;
		this.#onRoutine = options.onRoutine ?? (() => {});
		this.#onReopened = options.onReopened ?? (() => {});
	}

	get status(): FollowStatus {
		return this.#status;
	}

	/** The last revision handled. */
	get revision(): number | undefined {
		return this.#state.revision;
	}

	/** How many judgment events wait to be delivered. */
	get waiting(): number {
		return this.#state.pending().length;
	}

	start(): void {
		if (this.#running !== undefined) return;
		if (!this.#factory.hasToken) {
			if (this.#status === "no_token") return;
			this.#status = "no_token";
			this.#log("no factory token: not following the factory's events.");
			return;
		}
		this.#stopped = new AbortController();
		this.#status = "connecting";
		this.#running = this.#run().catch((error: unknown) => {
			// The state can't be written: stop rather than handle events that can't be kept.
			this.#status = "stopped";
			this.#log(`stopped following the factory's events: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	/** Stop following, and give the state up once nothing more will be written to it. */
	async stop(): Promise<void> {
		this.#stopped.abort();
		await this.#running;
		this.#running = undefined;
		this.#state.close();
		if (this.#status !== "no_token") this.#status = "stopped";
	}

	async #run(): Promise<void> {
		let attempt = 0;
		const stopped = this.#stopped.signal;
		while (!stopped.aborted) {
			const progressed = await this.#follow();
			if (stopped.aborted) return;
			if (progressed) attempt = 0;
			this.#status = "reconnecting";
			const ceiling = Math.min(this.#retryMaxMs, this.#retryMinMs * 2 ** attempt);
			attempt += 1;
			// Jitter, so a fleet of bridges doesn't come back in step.
			await sleep(ceiling / 2 + (Math.random() * ceiling) / 2, stopped);
		}
	}

	/** One connection to the stream, until it ends. Whether it got anywhere (opened and read something). */
	async #follow(): Promise<boolean> {
		const stopped = this.#stopped.signal;
		const connection = new AbortController();
		const onStop = () => connection.abort();
		stopped.addEventListener("abort", onStop);
		try {
			const opened = await this.#factory.events(this.#state.revision, connection.signal, this.#silenceMs);
			if (!opened.ok) {
				this.#trouble(`can't follow the factory's events: ${failureText(opened.failure)}; trying again`);
				return false;
			}
			if (this.#status !== "following") {
				const reopened = this.#status === "reconnecting";
				this.#status = "following";
				this.#lastTrouble = undefined;
				const from = this.#state.revision;
				this.#log(`following the factory's events${from === undefined ? "" : ` after revision ${from}`}`);
				if (reopened) this.#onReopened();
			}
			return await this.#read(opened.body, connection);
		} catch (error) {
			if (error instanceof Reconnect) {
				this.#trouble(error.message);
				return error.progressed;
			}
			throw error;
		} finally {
			stopped.removeEventListener("abort", onStop);
			connection.abort();
		}
	}

	/** Read the stream until it ends, stalls or an event can't be handled. Throws a {@link Reconnect} for the last two. */
	async #read(body: ReadableStream<Uint8Array>, connection: AbortController): Promise<boolean> {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		const parser = new SseParser();
		let progressed = false;
		try {
			for (;;) {
				const read = await this.#nextChunk(reader, connection);
				if (read === "silent") {
					this.#factory.streamed(false);
					throw new Reconnect("the factory's event stream went silent; reconnecting", true);
				}
				if (read.done) {
					if (!this.#stopped.signal.aborted) {
						this.#factory.streamed(false);
						this.#trouble("the factory's event stream ended; reconnecting");
					}
					return progressed;
				}
				// Anything on the stream, a heartbeat included, is the factory reaching the bridge.
				this.#factory.streamed(true);
				let items: ReturnType<SseParser["push"]>;
				try {
					items = parser.push(decoder.decode(read.value, { stream: true }));
				} catch (error) {
					throw new Reconnect(
						`${error instanceof Error ? error.message : "the event stream broke"}; reconnecting`,
						false,
					);
				}
				for (const item of items) {
					progressed = true;
					if (item.type === "comment") this.#comment(item.text);
					else await this.#event(item.event.id, item.event.event, item.event.data);
					if (this.#stopped.signal.aborted) return progressed;
				}
			}
		} catch (error) {
			if (error instanceof Reconnect || error instanceof EventStateError) throw error;
			if (this.#stopped.signal.aborted) return progressed;
			this.#factory.streamed(false);
			this.#trouble("the factory's event stream broke off; reconnecting");
			return progressed;
		} finally {
			reader.cancel().catch(() => {});
		}
	}

	/** The next chunk, or `silent` when none comes for the silence deadline. */
	async #nextChunk(
		reader: ReadableStreamDefaultReader<Uint8Array>,
		connection: AbortController,
	): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>> | "silent"> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const silent = new Promise<"silent">((resolve) => {
			timer = setTimeout(() => resolve("silent"), this.#silenceMs);
		});
		try {
			const result = await Promise.race([reader.read(), silent]);
			if (result === "silent") connection.abort();
			return result;
		} finally {
			clearTimeout(timer);
		}
	}

	/** `: from revision N` opens the stream: on the very first run, with no revision yet, the stream starts there. */
	#comment(text: string): void {
		if (this.#state.revision !== undefined) return;
		const from = revisionOf(/^from revision (\S+)$/.exec(text)?.[1]);
		if (from !== undefined) this.#state.handled(from);
	}

	async #event(id: string | undefined, kind: string, data: string): Promise<void> {
		const revision = revisionOf(id);
		const payload = parseJson(data, EventPayload.check);
		if (revision === undefined || payload === undefined) return;
		const last = this.#state.revision;
		// Handled already: a replay.
		if (last !== undefined && revision <= last) return;
		// A card is routine whatever its payload says: its text is never read, and it never causes a ticket read.
		if (kind === "card" || payload.ticket === null) {
			this.#routine(revision);
			return;
		}
		const key = payload.ticket;
		const stopped = this.#stopped.signal;
		const got = await this.#factory.ticketState(key, stopped);
		// Stopped meanwhile: nothing more is written, so another `otto link` can take the state over from here.
		if (stopped.aborted) return;
		if (!got.ok) {
			const { failure } = got;
			// A ticket the factory doesn't know (or a key that isn't one) has no state to judge: routine.
			if (failure.kind === "refused" || (failure.kind === "factory_error" && failure.type === "ticket_not_found")) {
				this.#routine(revision);
				return;
			}
			// Not handled: reconnect after the last revision handled, and judge it then.
			throw new Reconnect(`can't read a ticket to judge an event: ${failureText(failure)}; trying again`, false);
		}
		const judgment = judge(got.data);
		if (judgment === undefined) {
			this.#routine(revision);
			return;
		}
		const ticket = redactStrings(got.data.data, this.#redact);
		const { links, readAt, answeredAt } = got.data;
		const pending = { revision, ticket: key, kind: judgment.kind, data: ticket, readAt, answeredAt, ...links };
		const observed = this.#state.judged(judgment.identity, pending);
		if (observed !== undefined) {
			this.#log(`judgment event at revision ${revision}: ${judgment.kind} on ${key}`);
			this.#onJudgment?.(observed);
		}
	}

	#routine(revision: number): void {
		this.#state.handled(revision);
		this.#onRoutine();
	}

	#trouble(line: string): void {
		if (line === this.#lastTrouble) return;
		this.#lastTrouble = line;
		this.#log(line);
	}
}

/** Wait `ms`, or until `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done);
	});
}
