// The bridge's side of the factory: its configuration, its token, the GET-only proxy behind Otto's reads, and the three
// factory actions Otto may ask for (reply, retry, start) as fixed POST routes.
//
// The token never leaves this process except as the `Authorization` header of a request to the configured factory
// origin. Nothing here puts a configured value in an error message: a message says what is wrong, not what was given.
// This is apart from `config.ts`'s Access config on purpose: deploy setup rewrites `credentials.json` whole, so the
// factory token keeps its own file.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { arr, bool, compile, int, nullable, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import {
	type ActivityData,
	type ActivityTicket,
	type AgentBrief,
	type CommandAccepted,
	encode,
	type FactoryView,
	isoTime,
	parseJson,
	READ_NAMES,
	type ReadFailure,
	type ReadName,
	type ReadResult,
	type RunBrief,
	type RunFailure,
	type RunResult,
	type StatsData,
	type StatusData,
	type TicketBrief,
	type TicketData,
	type ViewTicket,
} from "@otto/core/protocol";
import { Agent as Dispatcher } from "undici";
import { ConfigError, isLoopback } from "./config.ts";
import { fingerprint } from "./event-state.ts";
import { failureText } from "./failure.ts";
import { ASKED_BY, judge } from "./follower.ts";
import { Redactor, urlHoldsSecret } from "./redact.ts";

export const DEFAULT_FACTORY_URL = "http://127.0.0.1:7731";
export const TOKEN_FILE = "factory-token";
export const MAKE_A_TOKEN =
	"Make one with `factory token create otto --scope act` (run it in the repo that owns .factory/), then set " +
	`OTTO_FACTORY_TOKEN or write it to $OTTO_HOME/${TOKEN_FILE} with mode 0600.`;

export type FactoryConfig = {
	/** The factory's origin, such as `http://127.0.0.1:7731`. */
	readonly url: URL;
	/** The `otto` client's token (scope `act`), when one is configured. */
	readonly token: string | undefined;
};

/** A token file holds one token (at most 512 characters) and a little whitespace; anything larger isn't read. */
const MAX_TOKEN_FILE_BYTES = 1024;

/** Tokens are printable and URL-safe, so a token is the same text in a URL, in JSON and on a terminal. */
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,512}$/;

/** The factory token alone, from `OTTO_FACTORY_TOKEN` or `<home>/factory-token`. See {@link loadFactoryConfig}. */
export function loadFactoryToken(
	env: Record<string, string | undefined>,
	home: string,
	onToken: (token: string) => void = () => {},
): string | undefined {
	const fromEnv = env.OTTO_FACTORY_TOKEN;
	if (fromEnv !== undefined && fromEnv !== "") {
		onToken(fromEnv);
		const token = fromEnv.trim();
		onToken(token);
		if (!TOKEN.test(token)) {
			throw new ConfigError("OTTO_FACTORY_TOKEN isn't a factory token: expected 16 to 512 URL-safe characters.");
		}
		return token;
	}
	const file = join(home, TOKEN_FILE);
	// Named, never printed: OTTO_HOME is the owner's to set, and could hold anything.
	const name = `$OTTO_HOME/${TOKEN_FILE}`;
	let fd: number;
	try {
		// Not through a symlink: the file itself must be the owner's. Nonblocking, so a FIFO can't hold startup up; the
		// descriptor's own stat then rejects anything but a regular file.
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (isCode(error, "ENOENT")) return undefined;
		if (isCode(error, "ELOOP")) {
			throw new ConfigError(`The factory token file (${name}) is a symlink; use a plain file.`);
		}
		throw new ConfigError(`Can't read the factory token file (${name}): ${codeOf(error)}.`);
	}
	try {
		// Everything about the file is checked before a byte of it is read: what is rejected is never read, and a
		// rejection says nothing of what the file holds.
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new ConfigError(`The factory token file (${name}) isn't a regular file.`);
		if ((stat.mode & 0o077) !== 0) {
			throw new ConfigError(
				`The factory token file (${name}) can be read by others; make it private with \`chmod 600 "${name}"\`.`,
			);
		}
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) {
			throw new ConfigError(`The factory token file (${name}) belongs to another user.`);
		}
		if (stat.size > MAX_TOKEN_FILE_BYTES) {
			throw new ConfigError(`The factory token file (${name}) is too large to hold a factory token.`);
		}
		// Bounded, whatever the file grows to after the stat.
		const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
		let length = 0;
		for (let read = -1; read !== 0 && length < buffer.length; length += read) {
			read = readSync(fd, buffer, length, buffer.length - length, null);
		}
		const token = buffer.toString("utf8", 0, Math.min(length, MAX_TOKEN_FILE_BYTES)).trim();
		if (token !== "") onToken(token);
		if (length > MAX_TOKEN_FILE_BYTES) {
			throw new ConfigError(`The factory token file (${name}) is too large to hold a factory token.`);
		}
		if (!TOKEN.test(token)) {
			throw new ConfigError(
				`The factory token file (${name}) doesn't hold a factory token: expected 16 to 512 URL-safe characters.`,
			);
		}
		return token;
	} finally {
		closeSync(fd);
	}
}

/**
 * The bridge's factory settings: `OTTO_FACTORY_URL` and the token from `OTTO_FACTORY_TOKEN` or `<home>/factory-token`.
 * `onToken` gets the token as soon as it is known, before anything else is checked, so the caller can scrub it from
 * whatever it prints next.
 */
export function loadFactoryConfig(
	env: Record<string, string | undefined>,
	home: string,
	onToken: (token: string) => void = () => {},
): FactoryConfig {
	const token = loadFactoryToken(env, home, onToken);
	const url = factoryUrl(env.OTTO_FACTORY_URL || DEFAULT_FACTORY_URL, token);
	return { url, token };
}

function factoryUrl(raw: string, token: string | undefined): URL {
	if (token !== undefined && urlHoldsSecret(raw, token)) {
		throw new ConfigError("OTTO_FACTORY_URL contains the factory token. Give the token on its own, never in a URL.");
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError(`OTTO_FACTORY_URL isn't a URL. Give the factory's origin, such as ${DEFAULT_FACTORY_URL}.`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ConfigError("OTTO_FACTORY_URL must be an http or https URL.");
	}
	if (url.protocol === "http:" && !isLoopback(url.hostname)) {
		throw new ConfigError(
			"OTTO_FACTORY_URL must be https://, or http:// to 127.0.0.1 or [::1]: the bridge sends its token only over TLS or to this machine.",
		);
	}
	if (url.username !== "" || url.password !== "") {
		throw new ConfigError("OTTO_FACTORY_URL must not carry credentials; the bridge sends its token as a header.");
	}
	if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
		throw new ConfigError(
			`OTTO_FACTORY_URL must be just the factory's origin, such as ${DEFAULT_FACTORY_URL}: no path, query or fragment.`,
		);
	}
	return new URL(url.origin);
}

/**
 * Straight to the address, never through a proxy. Node's own dispatcher may send a request through `HTTP_PROXY`
 * (`NODE_USE_ENV_PROXY`), and a plaintext request through a proxy shows the token to it: so a plaintext request, allowed
 * only to a loopback address, always takes this one.
 */
let direct: Dispatcher | undefined;
const directAgent = (): Dispatcher => {
	direct ??= new Dispatcher();
	return direct;
};

const isCode = (error: unknown, code: string) =>
	typeof error === "object" && error !== null && "code" in error && error.code === code;
const codeOf = (error: unknown) =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: "unknown error";

// What the bridge reads of the factory's answers. Open objects: the factory may add fields, and only these leave.
const Problem = compile(obj({ type: str(), status: int() }, { open: true }));
/** A ticket key, `<slug>-<hash8>`: the factory's own pattern, so a key is never a path. */
const TicketKey = str({ pattern: "^[a-z0-9-]+$", minLength: 1, maxLength: 200 });
const ticketFields = {
	key: TicketKey,
	displayRef: str(),
	title: str(),
	stage: str(),
	status: str(),
	statusReason: nullable(str()),
	needsUser: bool(),
	progress: obj(
		{ done: int(), total: int(), current: nullable(obj({ label: str() }, { open: true })) },
		{ open: true },
	),
	updatedAt: str(),
};
const Ticket = obj(ticketFields, { open: true });
const OpenPage = obj({ items: arr(Ticket), nextCursor: nullable(str()) }, { open: true });
const TicketPage = compile(OpenPage);
const ActivityItem = obj(
	{
		...ticketFields,
		finishedAt: nullable(str()),
		pullRequest: nullable(obj({ state: oneOf(["open", "merged", "closed"]) }, { open: true })),
	},
	{ open: true },
);
const ActivityPage = obj({ items: arr(ActivityItem), nextCursor: nullable(str()) }, { open: true });
const activityPage = compile(ActivityPage);
/** A page whose every time is one: a time is compared with `since` and crosses the link, so it can't be other text. */
const isActivityPage = (value: unknown): value is Static<typeof ActivityPage> =>
	activityPage.check(value) &&
	value.items.every(
		({ updatedAt, finishedAt }) =>
			isoTime(updatedAt) !== undefined && (finishedAt === null || isoTime(finishedAt) !== undefined),
	);
const Attention = obj({ id: opt(str()), kind: str(), status: str(), question: str() }, { open: true });
const TicketDetail = compile(obj({ ...ticketFields, attention: arr(Attention) }, { open: true }));
const Run = obj(
	{
		id: str(),
		stage: str(),
		task: nullable(str()),
		status: str(),
		outcomeKind: str(),
		round: int(),
		startedAt: nullable(str()),
		endedAt: nullable(str()),
	},
	{ open: true },
);
const RunPage = compile(obj({ items: arr(Run), nextCursor: nullable(str()) }, { open: true }));
const statsFields = {
	started: int(),
	handedOff: int(),
	mergeRate: nullable(num()),
	costUsd: num(),
	neededAPerson: int(),
};
const Stats = compile(obj(statsFields, { open: true }));
const FullStats = compile(
	obj(
		{
			...statsFields,
			outcomes: obj({ merged: int(), abandoned: int(), cancelled: int(), open: int(), unknown: int() }, { open: true }),
			interventions: obj(
				{
					questions: int(),
					replies: int(),
					limitPauses: int(),
					stops: int(),
					manualRetries: int(),
					manualCompletes: int(),
				},
				{ open: true },
			),
			medianMs: obj(
				{
					lead: nullable(num()),
					factory: nullable(num()),
					waiting: nullable(num()),
					handoffToMerge: nullable(num()),
				},
				{ open: true },
			),
		},
		{ open: true },
	),
);
const Agent = obj(
	{
		runId: str(),
		ticket: TicketKey,
		stage: str(),
		task: nullable(str()),
		model: str(),
		startedAt: nullable(str()),
	},
	{ open: true },
);
const AgentList = compile(obj({ items: arr(Agent) }, { open: true }));
// What the factory answers an accepted command. Open: only these three fields leave.
const Accepted = compile(obj({ message: str(), revision: int({ minimum: 0 }), ticket: str() }, { open: true }));
const Me = obj({ name: str(), scope: oneOf(["read", "act"]) }, { open: true });
const me = compile(Me);
export type FactoryClient = { readonly name: string; readonly scope: Static<typeof Me>["scope"] };

/** A problem's `type` passes on only when it looks like one, so nothing else of the answer crosses the link. */
const PROBLEM_TYPE = /^[a-z][a-z0-9_]{0,63}$/;

export type FactoryOptions = {
	readonly url: URL;
	readonly token: string | undefined;
	/** Each read gives up after this long. */
	readonly timeoutMs?: number;
	readonly fetch?: typeof fetch;
	/**
	 * The redaction the link applies to each string it sends ({@link Link.redact}), so the projection and the frame share
	 * one policy: a `displayRef` it would change is left out, since it would no longer be an `owner/repo#n` ref. Defaults
	 * to redacting this factory's token.
	 */
	readonly redact?: (text: string) => string;
	/**
	 * Whether the factory can be reached, each time that changes: as the bridge's requests to it (Otto's reads, the
	 * event stream and its ticket reads) last found it. Any answer, an error included, is reachable; no connection, or
	 * an answer that didn't come in time or broke off, is not.
	 */
	readonly onReach?: (reachable: boolean) => void;
	/** The latest time an earlier process gave a view or a ticket's detail: every time given here is later. */
	readonly stampedAt?: number;
};

type Got<T> = { ok: true; data: T } | { ok: false; failure: ReadFailure };

/** The factory actions Otto may ask the bridge for. */
export const FACTORY_ACTIONS = ["factory_reply", "factory_retry", "factory_start"] as const;
export type FactoryAction = (typeof FACTORY_ACTIONS)[number];
export const isFactoryAction = (action: string): action is FactoryAction =>
	(FACTORY_ACTIONS as readonly string[]).includes(action);

/** Who the bridge acts for, as the factory records it beside the client (`otto`). Stored by the factory, unverified. */
export const ON_BEHALF_OF = "owner";
/** An action waits for the factory at most this long, however far its run's deadline is. */
const MAX_ACTION_MS = 5 * 60_000;
/** The longest answer the bridge passes on to a ticket. */
const MAX_ANSWER_LENGTH = 20_000;

/** A POST the bridge makes: its JSON body and its idempotency key (the run's request ID). */
type Post = { readonly body: unknown; readonly idempotencyKey: string };

/** An attention item as the bridge itself keeps it, to tell one state of a ticket from another. Never sent to Otto. */
export type AttentionState = { readonly id: string | undefined; readonly kind: string; readonly status: string };

/** A ticket as the event follower reads it: the `ticket` read's data, and beside it its attention items' IDs and its links. */
export type TicketState = {
	readonly data: TicketData;
	readonly attention: readonly AttentionState[];
	readonly links: Links;
	/** When its detail was asked for, and when it was answered: the state it shows is from between the two. */
	readonly readAt: number;
	readonly answeredAt: number;
};
type Links = Pick<ViewTicket, "issue" | "pullRequest">;

/**
 * One try at the Factory view: the whole view, or none and why, in words for the owner. `retry` when trying again soon
 * may give one: the factory changed under the read, or didn't answer.
 */
export type ViewRead =
	| { readonly ok: true; readonly view: FactoryView }
	| { readonly ok: false; readonly retry: boolean; readonly why: string };

/** The most pages of open tickets a view reads, {@link VIEW_PAGE_SIZE} (the factory's most) at a time. */
export const MAX_VIEW_PAGES = 5;
const VIEW_PAGE_SIZE = 200;
/** The most ticket details a view reads: past them, what a ticket waits for is unknown. */
export const MAX_VIEW_DETAILS = 20;
/** The largest view sent, as JSON: Otto keeps it (and its status part beside it) in one stored document, 2 MB at most. */
export const MAX_VIEW_BYTES = 512 * 1024;
const MAX_LINK_LENGTH = 2048;

const FACTORY_CHANGED: ViewRead = { ok: false, retry: true, why: "the factory changed while it was read" };

export type EventStream = { ok: true; body: ReadableStream<Uint8Array> } | { ok: false; failure: ReadFailure };

/**
 * Otto's reads of the factory, as fixed GET routes on one origin. A read not on the allowlist, a bad parameter, or no
 * token is refused before the network.
 */
export class Factory {
	readonly #url: URL;
	readonly #token: string | undefined;
	readonly #timeoutMs: number;
	readonly #fetch: typeof fetch;
	readonly #redact: (text: string) => string;
	readonly #onReach: (reachable: boolean) => void;
	#reachable: boolean | undefined;
	/** How many views passed the moment they are of, whether or not they gave one. */
	#viewMoments = 0;
	/** The last time {@link Factory.#stamp} gave. */
	#stamped: number;

	constructor(options: FactoryOptions) {
		this.#url = new URL(options.url.origin);
		this.#token = options.token;
		this.#timeoutMs = options.timeoutMs ?? 5_000;
		this.#fetch = options.fetch ?? fetch;
		this.#stamped = options.stampedAt ?? 0;
		this.#redact = options.redact ?? tokenRedactor(options.token);
		this.#onReach = options.onReach ?? (() => {});
	}

	/** Whether the factory could be reached the last time the bridge asked it anything; undefined before it has. */
	get reachable(): boolean | undefined {
		return this.#reachable;
	}

	/**
	 * What the event follower found of the open stream: a chunk (an event or a heartbeat) is the factory reaching the
	 * bridge; silence past its deadline, an end or a break is not. Its headers alone don't count (`events`): a factory
	 * that sends them and then nothing is down for the bridge.
	 */
	streamed(reachable: boolean): void {
		this.#reached(reachable);
	}

	/** A request got no whole answer: the factory is down, unless the bridge itself gave the request up. */
	#missed(deadline: AbortSignal): void {
		const givenUp = deadline.aborted && (deadline.reason as { name?: unknown } | undefined)?.name !== "TimeoutError";
		if (!givenUp) this.#reached(false);
	}

	#reached(reachable: boolean): void {
		if (reachable === this.#reachable) return;
		this.#reachable = reachable;
		this.#onReach(reachable);
	}

	get url(): string {
		return this.#url.origin;
	}

	get hasToken(): boolean {
		return this.#token !== undefined;
	}

	/** The redaction this factory's projections are checked against: at least its own token. */
	get redact(): (text: string) => string {
		return this.#redact;
	}

	/**
	 * One of Otto's reads by name. Never throws. The whole read, every factory request in it, shares one deadline
	 * (`timeoutMs`), so it settles well within Otto's own wait for the result.
	 */
	async read(name: string, params: unknown): Promise<ReadResult> {
		if (!isReadName(name)) return refused(`no read named ${JSON.stringify(name.slice(0, 64))}`);
		const deadline = AbortSignal.timeout(this.#timeoutMs);
		switch (name) {
			case "status":
				if (!isEmpty(params)) return refused("the status read takes no parameters");
				return this.#status(deadline);
			case "ticket": {
				const ticket = onlyParams(params, ["ticket"], ["ticket"])?.ticket;
				if (ticket === undefined) return refused("the ticket read takes one parameter, ticket: a key or a ref");
				if (isTicketKey(ticket)) return this.#ticket(ticket, deadline);
				if (TICKET_REF.test(ticket)) return this.#ticketByRef(ticket, deadline);
				return refused("ticket must be a ticket key (<slug>-<hash8>) or a ref (owner/repo#n)");
			}
			case "stats": {
				const window = onlyParams(params, ["from", "to"], []);
				if (window === undefined) return refused("the stats read takes only from and to, as ISO dates");
				const query = new URLSearchParams();
				for (const key of ["from", "to"] as const) {
					const value = window[key];
					if (value === undefined) continue;
					const time = isoTime(value);
					if (time === undefined) return refused(`${key} must be an ISO date, such as 2026-12-01`);
					query.set(key, time);
				}
				return this.#stats(query, deadline);
			}
			case "activity": {
				const given = onlyParams(params, ["since", "until"], ["since"]);
				if (given?.since === undefined)
					return refused("the activity read takes since, and optionally until: ISO dates or UTC times");
				const since = isoTime(given.since);
				const until = given.until === undefined ? undefined : isoTime(given.until);
				if (since === undefined || (given.until !== undefined && until === undefined))
					return refused("since and until must be ISO dates or UTC times, such as 2026-12-01");
				return this.#activity(since, until, deadline);
			}
			default: {
				const _exhaustive: never = name;
				return refused("unknown read");
			}
		}
	}

	/**
	 * One of Otto's factory actions, as a fixed POST route with the token, `Idempotency-Key: <requestId>` (so sending it
	 * again gets the factory's first result, never a second command) and `X-Factory-On-Behalf-Of: owner`. Never throws.
	 * An unknown action, a bad parameter, or no token is refused before the network. It waits for the factory until
	 * `deadline` (epoch milliseconds), at most five minutes.
	 */
	async act(
		action: string,
		params: unknown,
		{ requestId, deadline }: { requestId: string; deadline: number },
	): Promise<RunResult> {
		const result = await this.#act(action, params, requestId, deadline);
		return result.ok ? result : { ok: false as const, failure: runFailure(result.failure) };
	}

	async #act(action: string, params: unknown, requestId: string, deadline: number): Promise<Got<CommandAccepted>> {
		if (!isFactoryAction(action)) return refused(`no factory action named ${JSON.stringify(action.slice(0, 64))}`);
		if (this.#token === undefined) return refused(`no factory token configured. ${MAKE_A_TOKEN}`);
		if (requestId.length < 1 || requestId.length > 255) return refused("the request ID can't be an idempotency key");
		const signal = AbortSignal.timeout(Math.max(0, Math.min(deadline - Date.now(), MAX_ACTION_MS)));
		const post = (route: string, body: unknown) => this.#post(route, { body, idempotencyKey: requestId }, signal);
		switch (action) {
			case "factory_reply": {
				const given = onlyParams(params, ["ticket", "answer"], ["ticket", "answer"]);
				if (given?.ticket === undefined || given.answer === undefined || given.answer.trim() === "")
					return refused("factory_reply takes ticket (a key or a ref) and answer (some text)");
				if (given.answer.length > MAX_ANSWER_LENGTH)
					return refused(`the answer is longer than ${MAX_ANSWER_LENGTH} characters`);
				if (!isTicketKey(given.ticket) && !TICKET_REF.test(given.ticket)) return refused(TICKET_PARAM);
				const key = await this.#keyOf(given.ticket, signal);
				if (!key.ok) return key;
				return post(`/v1/tickets/${encodeURIComponent(key.data)}/replies`, { answer: given.answer });
			}
			case "factory_retry": {
				const ticket = onlyParams(params, ["ticket"], ["ticket"])?.ticket;
				if (ticket === undefined) return refused("factory_retry takes one parameter, ticket: a key or a ref");
				if (!isTicketKey(ticket) && !TICKET_REF.test(ticket)) return refused(TICKET_PARAM);
				const key = await this.#keyOf(ticket, signal);
				if (!key.ok) return key;
				return post(`/v1/tickets/${encodeURIComponent(key.data)}/retries`, {});
			}
			case "factory_start": {
				const ref = onlyParams(params, ["ref"], ["ref"])?.ref;
				if (ref === undefined || !TICKET_REF.test(ref))
					return refused("factory_start takes one parameter, ref: an issue as owner/repo#n");
				return post("/v1/tickets", { ref });
			}
			default: {
				const _exhaustive: never = action;
				return refused("unknown action");
			}
		}
	}

	/** A ticket key as given, or a ref's ticket key as the factory finds it (as the `ticket` read does). */
	async #keyOf(ticket: string, deadline: AbortSignal): Promise<Got<string>> {
		if (isTicketKey(ticket)) return { ok: true, data: ticket };
		return this.#keyByRef(ticket, deadline);
	}

	/** POST one fixed route with a JSON body; the factory's `202` is the command it accepted. */
	async #post(route: string, post: Post, deadline: AbortSignal): Promise<Got<CommandAccepted>> {
		const sent = await this.#send(route, "application/json", deadline, { post });
		if (!sent.ok) return sent;
		const response = sent.data;
		let body: string;
		try {
			body = await response.text();
		} catch {
			this.#reached(false);
			// Sent, and its answer lost: whether the factory took it is unknown. Sent again, the key gets the first result.
			return unreachable(deadline.aborted ? TOO_LATE : "the factory's answer broke off");
		}
		if (response.status < 200 || response.status >= 300) {
			return { ok: false, failure: problemOf(response.status, body) };
		}
		const accepted = parseJson(body, Accepted.check);
		if (accepted === undefined) {
			return { ok: false, failure: { kind: "factory_error", type: "unexpected_response", status: response.status } };
		}
		const { message, revision, ticket } = accepted;
		return { ok: true, data: { message, revision, ticket } };
	}

	/** Which client the token reads as (`GET /v1/me`). */
	async me(): Promise<Got<FactoryClient>> {
		const got = await this.#get("/v1/me", me.check, AbortSignal.timeout(this.#timeoutMs));
		return got.ok ? { ok: true, data: { name: got.data.name, scope: got.data.scope } } : got;
	}

	/**
	 * A ticket by key for the event follower: the same projection as the `ticket` read, with the attention items' IDs,
	 * under the same deadline. Refuses anything but a ticket key before the network.
	 */
	async ticketState(key: string, signal?: AbortSignal): Promise<Got<TicketState>> {
		if (!isTicketKey(key)) return refused("ticket must be a ticket key (<slug>-<hash8>)");
		const deadline = AbortSignal.timeout(this.#timeoutMs);
		const got = await this.#ticketState(
			key,
			signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
			MAX_DETAIL_READS,
		);
		return got.ok && got.data.overlaps ? OVERLAPPED_TICKET : got;
	}

	/**
	 * Open the factory's event stream (`GET /v1/events`), after `revision` when there is one. `signal` ends it. Opening
	 * it (its headers, or the whole of an error answer) must take at most `openWithinMs`; the stream itself is
	 * long-lived, so its body has no deadline here, and the caller watches it for silence.
	 */
	async events(
		revision: number | undefined,
		signal: AbortSignal,
		openWithinMs = this.#timeoutMs,
	): Promise<EventStream> {
		const route = revision === undefined ? "/v1/events" : `/v1/events?${new URLSearchParams({ since: `${revision}` })}`;
		const opening = new AbortController();
		const timer = setTimeout(() => opening.abort(), openWithinMs);
		try {
			// The stream's headers don't say the factory is reachable: its first chunk does (`streamed`).
			const sent = await this.#send(route, "text/event-stream", AbortSignal.any([signal, opening.signal]), {
				answerReaches: false,
			});
			if (!sent.ok) return sent;
			const response = sent.data;
			if (response.status < 200 || response.status >= 300) {
				let body: string;
				try {
					body = await response.text();
				} catch {
					this.#reached(false);
					return unreachable(opening.signal.aborted ? TOO_LATE : "the factory's answer broke off");
				}
				// A whole error answer is the factory answering, as for any read: reachable.
				this.#reached(true);
				return { ok: false, failure: problemOf(response.status, body) };
			}
			const type = response.headers.get("content-type") ?? "";
			if (response.body === null || !type.toLowerCase().startsWith("text/event-stream")) {
				void response.body?.cancel().catch(() => {});
				return { ok: false, failure: { kind: "factory_error", type: "unexpected_response", status: response.status } };
			}
			return { ok: true, body: response.body };
		} finally {
			// Opened (or failed): from here on only `signal` ends the stream.
			clearTimeout(timer);
		}
	}

	async #status(deadline: AbortSignal): Promise<ReadResult> {
		const [tickets, agents] = await Promise.all([
			this.#get("/v1/tickets?status=open", TicketPage.check, deadline),
			this.#get("/v1/agents", AgentList.check, deadline),
		]);
		if (!tickets.ok) return tickets;
		if (!agents.ok) return agents;
		const data: StatusData = {
			tickets: tickets.data.items.map((ticket) => ticketBrief(ticket, this.#redact)),
			more: tickets.data.nextCursor !== null,
			agents: agents.data.items.map(agentBrief),
		};
		return { ok: true, data };
	}

	/**
	 * One try at the Factory view: every page of open tickets, the running agents, and the detail of each ticket that
	 * waits on the owner, judged as the event follower judges it. At most twice ({@link MAX_VIEW_PAGES} + 1),
	 * and {@link MAX_VIEW_DETAILS}, GETs, each under its own deadline. All or nothing: a read that failed anywhere, or whose
	 * parts are from either side of a change, gives no view.
	 *
	 * The tickets and the agents are separate requests, so both are read again after all the rest: when both times gave
	 * the same, every page and the agents stood as they were read at one moment, the end of the first time (a ticket's
	 * `updatedAt` moves with its state, and a run's ID is its own, so none changed and changed back). `revision`, the
	 * event stream's last revision handled (undefined when the stream isn't followed), can't show that by itself, as it
	 * lags and a change may bring no event; over several pages it must stand still as well.
	 *
	 * Once `signal` aborts, the read is given up, and gives no view.
	 */
	async view(revision: () => number | undefined, signal?: AbortSignal): Promise<ViewRead> {
		const before = revision();
		const deadline = () => {
			const timeout = AbortSignal.timeout(this.#timeoutMs);
			return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
		};
		const listAll = () =>
			Promise.all([this.#openTickets(deadline), this.#get("/v1/agents", AgentList.check, deadline())]);
		const [listed, agents] = await listAll();
		// The moment the view is of, when both times below match.
		const readAt = this.#stamp();
		this.#viewMoments += 1;
		if (!listed.ok) return noView(listed.failure);
		if (!agents.ok) return noView(agents.failure);
		const { tickets, pages, more } = listed.data;
		if (more)
			return { ok: false, retry: false, why: `the factory has more than ${MAX_VIEW_PAGES} pages of open tickets` };
		if (pages > 1 && before === undefined) {
			const why = "the factory has several pages of open tickets, and its events aren't followed now";
			return { ok: false, retry: true, why };
		}
		if (new Set(tickets.map(({ key }) => key)).size < tickets.length) return FACTORY_CHANGED;

		const asking = tickets.filter((ticket) => ticket.needsUser || judge(stateOf(ticket, [])) !== undefined);
		const waiting = new Map<string, ViewTicket["waiting"]>(asking.map(({ key }) => [key, "unknown"]));
		const detailLinks = new Map<string, Links>();
		const details = await Promise.all(
			asking.slice(0, MAX_VIEW_DETAILS).map(async (summary) => ({
				summary,
				detail: await this.#get(`/v1/tickets/${encodeURIComponent(summary.key)}`, TicketDetail.check, deadline()),
			})),
		);
		for (const { summary, detail } of details) {
			// Listed, and then not there: answered on either side of a change, as in `TORN_TICKET`.
			if (isNotFound(detail)) return FACTORY_CHANGED;
			if (!detail.ok) return noView(detail.failure);
			const { key, status, updatedAt, attention } = detail.data;
			if (key !== summary.key || status !== summary.status || updatedAt !== summary.updatedAt) return FACTORY_CHANGED;
			detailLinks.set(key, this.#links(detail.data));
			const judgment = judge(stateOf(detail.data, attention));
			if (judgment === undefined) {
				waiting.set(key, null);
				continue;
			}
			const { kind, identity } = judgment;
			const item = attention.find((item) => item.kind === ASKED_BY[kind] && item.status === "open");
			waiting.set(key, { kind, identity: fingerprint(identity), question: item?.question ?? null });
		}
		const briefs = tickets.map((ticket) => this.#viewBrief(ticket));
		const [listedAgain, agentsAgain] = await listAll();
		if (!listedAgain.ok) return noView(listedAgain.failure);
		if (!agentsAgain.ok) return noView(agentsAgain.failure);
		const same =
			!listedAgain.data.more &&
			listedAgain.data.pages === pages &&
			isDeepStrictEqual(
				listedAgain.data.tickets.map((ticket) => this.#viewBrief(ticket)),
				briefs,
			) &&
			isDeepStrictEqual(agentSet(agentsAgain.data.items), agentSet(agents.data.items));
		if (!same || (pages > 1 && revision() !== before)) return FACTORY_CHANGED;
		const view: FactoryView = {
			readAt,
			tickets: briefs.map((brief) => ({
				...detailLinks.get(brief.key),
				...brief,
				waiting: waiting.get(brief.key) ?? null,
			})),
			agents: agents.data.items.map(agentBrief),
		};
		if (Buffer.byteLength(encode({ type: "view", view })) > MAX_VIEW_BYTES) {
			return { ok: false, retry: false, why: "the factory's open tickets are too large to send" };
		}
		return { ok: true, view };
	}

	/** Every open ticket, page by page, up to {@link MAX_VIEW_PAGES}; `more` when that left a page unread. */
	async #openTickets(
		deadline: () => AbortSignal,
	): Promise<Got<{ tickets: Static<typeof Ticket>[]; pages: number; more: boolean }>> {
		const tickets: Static<typeof Ticket>[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const query = new URLSearchParams({
				status: "open",
				limit: `${VIEW_PAGE_SIZE}`,
				...(cursor === null ? {} : { cursor }),
			});
			const page: Got<Static<typeof OpenPage>> = await this.#get(`/v1/tickets?${query}`, TicketPage.check, deadline());
			if (!page.ok) return page;
			tickets.push(...page.data.items);
			cursor = page.data.nextCursor;
			pages += 1;
		} while (cursor !== null && pages < MAX_VIEW_PAGES);
		return { ok: true, data: { tickets, pages, more: cursor !== null } };
	}

	/** A listed ticket as the view gives it, but for what it waits for. */
	#viewBrief(ticket: Static<typeof Ticket>): Omit<ViewTicket, "waiting"> {
		return { ...ticketBrief(ticket, this.#redact), ...this.#links(ticket) };
	}

	/**
	 * A ticket's links to its issue and pull request, each only when {@link Factory.#link} lets it cross. The issue's is
	 * its `sourceRef`, else its `source`'s URL, which only a detail has.
	 */
	#links(ticket: Record<string, unknown>): Links {
		const urlOf = (value: unknown) =>
			typeof value === "object" && value !== null && "url" in value ? value.url : undefined;
		const issue = this.#link(ticket.sourceRef) ?? this.#link(urlOf(ticket.source));
		const pullRequest = this.#link(urlOf(ticket.pullRequest));
		return { ...(issue === undefined ? {} : { issue }), ...(pullRequest === undefined ? {} : { pullRequest }) };
	}

	/**
	 * A link as it crosses to Otto: an `https:` URL with no credentials, that redaction would leave whole. Anything else
	 * (a local ticket's ref can be a path) is left out.
	 */
	#link(value: unknown): string | undefined {
		if (typeof value !== "string" || !URL.canParse(value)) return undefined;
		const { protocol, username, password, href } = new URL(value);
		if (protocol !== "https:" || username !== "" || password !== "" || href.length > MAX_LINK_LENGTH) return undefined;
		if (this.#token !== undefined && urlHoldsSecret(href, this.#token)) return undefined;
		return this.#redact(href) === href ? href : undefined;
	}

	/** A ref's ticket: the factory's search by ref (open or finished), then that ticket by its key. */
	async #ticketByRef(ref: string, deadline: AbortSignal): Promise<ReadResult> {
		const key = await this.#keyByRef(ref, deadline);
		if (!key.ok) return key;
		return this.#ticket(key.data, deadline);
	}

	/** A ref's ticket key: the factory's search by ref (open or finished). */
	async #keyByRef(ref: string, deadline: AbortSignal): Promise<Got<string>> {
		const query = new URLSearchParams({ ref, status: "all" });
		const page = await this.#get(`/v1/tickets?${query}`, TicketPage.check, deadline);
		if (!page.ok) return page;
		const found = page.data.items.find((ticket) => ticket.displayRef === ref) ?? page.data.items[0];
		if (found === undefined || !isTicketKey(found.key)) return NO_SUCH_TICKET;
		return { ok: true, data: found.key };
	}

	/**
	 * The time now, later than every time given before: views and ticket details keep the order they were read in though
	 * the clock is set back meanwhile, or two come within a millisecond. Otto takes no time as later than its own now.
	 */
	#stamp(): number {
		this.#stamped = Math.max(Date.now(), this.#stamped + 1);
		return this.#stamped;
	}

	async #ticket(key: string, deadline: AbortSignal): Promise<ReadResult> {
		// Told as it is, not ordered against the views: one read is enough.
		const got = await this.#ticketState(key, deadline, 1);
		return got.ok ? { ok: true, data: got.data.data } : got;
	}

	/**
	 * A ticket's detail and its runs, read side by side. `ticket_not_found` only when nothing says otherwise: when one
	 * read finds the ticket and the other doesn't, they were answered on either side of a change, so the read failed and
	 * tells nothing of the ticket.
	 *
	 * A detail asked for before a view's moment and answered after it may show the ticket as it was on either side, so it
	 * is read again, `tries` times in all: Otto can then order the two by `readAt` alone. `overlaps` when the last one did
	 * too.
	 */
	async #ticketState(
		key: string,
		deadline: AbortSignal,
		tries: number,
	): Promise<Got<TicketState & { readonly overlaps: boolean }>> {
		const route = `/v1/tickets/${encodeURIComponent(key)}`;
		const readDetail = async () => {
			for (let left = tries - 1; ; left--) {
				const readAt = this.#stamp();
				const moments = this.#viewMoments;
				const detail = await this.#get(route, TicketDetail.check, deadline);
				const overlaps = this.#viewMoments !== moments;
				if (!detail.ok || !overlaps || left <= 0) return { detail, readAt, answeredAt: this.#stamp(), overlaps };
			}
		};
		const [{ detail, readAt, answeredAt, overlaps }, runs] = await Promise.all([
			readDetail(),
			this.#runs(`${route}/runs`, deadline),
		]);
		if ((detail.ok && isNotFound(runs)) || (runs.ok && isNotFound(detail))) return TORN_TICKET;
		if (!detail.ok) return detail;
		if (!runs.ok) return runs;
		const latest = runs.data.runs.slice(-MAX_RUNS);
		const data: TicketData = {
			ticket: ticketBrief(detail.data, this.#redact),
			attention: detail.data.attention.map(({ kind, status, question }) => ({ kind, status, question })),
			runs: latest.map(runBrief),
			moreRuns: runs.data.runs.length > latest.length,
			newerRuns: runs.data.newerRuns,
		};
		const attention = detail.data.attention.map(({ id, kind, status }) => ({ id, kind, status }));
		return { ok: true, data: { data, attention, links: this.#links(detail.data), readAt, answeredAt, overlaps } };
	}

	/**
	 * A ticket's runs, oldest first: every page, up to a bound. `newerRuns` when the bound left a page unread: the factory
	 * serves runs oldest first, so what it holds back is newer than what was read.
	 */
	async #runs(route: string, deadline: AbortSignal): Promise<Got<{ runs: Static<typeof Run>[]; newerRuns: boolean }>> {
		const runs: Static<typeof Run>[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MAX_RUN_PAGES; page++) {
			const query = new URLSearchParams({ limit: "200", ...(cursor === null ? {} : { cursor }) });
			const got = await this.#get(`${route}?${query}`, RunPage.check, deadline);
			if (!got.ok) return got;
			runs.push(...got.data.items);
			cursor = got.data.nextCursor;
			if (cursor === null) break;
		}
		return { ok: true, data: { runs, newerRuns: cursor !== null } };
	}

	async #stats(query: URLSearchParams, deadline: AbortSignal): Promise<ReadResult> {
		const search = query.size === 0 ? "" : `?${query}`;
		const got = await this.#get(`/v1/stats/summary${search}`, Stats.check, deadline);
		if (!got.ok) return got;
		const { started, handedOff, mergeRate, costUsd, neededAPerson } = got.data;
		const data: StatsData = { started, handedOff, mergeRate, costUsd, neededAPerson };
		return { ok: true, data };
	}

	/**
	 * What ran from `since` up to, not including, `until` (up to now without one): the tickets last updated in that
	 * window, and the totals for those started in it.
	 */
	async #activity(since: string, until: string | undefined, deadline: AbortSignal): Promise<ReadResult> {
		const before = until === undefined ? Number.POSITIVE_INFINITY : Date.parse(until);
		const updated = await this.#updatedIn(Date.parse(since), before, deadline);
		if (!updated.ok) return updated;
		const query = new URLSearchParams({ from: since, ...(until === undefined ? {} : { to: until }) });
		const stats = await this.#get(`/v1/stats/summary?${query}`, FullStats.check, deadline);
		if (!stats.ok) return stats;
		const { started, handedOff, mergeRate, costUsd, neededAPerson, outcomes, interventions, medianMs } = stats.data;
		const { merged, abandoned, cancelled, open, unknown } = outcomes;
		const { questions, replies, limitPauses, stops, manualRetries, manualCompletes } = interventions;
		const { lead, factory, waiting, handoffToMerge } = medianMs;
		const data: ActivityData = {
			...updated.data,
			stats: {
				started,
				handedOff,
				mergeRate,
				costUsd,
				neededAPerson,
				outcomes: { merged, abandoned, cancelled, open, unknown },
				interventions: { questions, replies, limitPauses, stops, manualRetries, manualCompletes },
				medianMs: { lead, factory, waiting, handoffToMerge },
			},
		};
		return { ok: true, data };
	}

	/**
	 * The tickets last updated at or after `since` and before `until` (epoch milliseconds), in any status, newest first, at
	 * most {@link MAX_ACTIVITY_TICKETS}. The factory lists the last updated first: the newer ones are passed over, and the
	 * first older one ends the paging.
	 */
	async #updatedIn(
		since: number,
		until: number,
		deadline: AbortSignal,
	): Promise<Got<Pick<ActivityData, "tickets" | "more">>> {
		const tickets: ActivityTicket[] = [];
		let cursor: string | null = null;
		do {
			// One more than the cap, so one page usually tells whether there are more.
			const query = new URLSearchParams({
				status: "all",
				limit: `${MAX_ACTIVITY_TICKETS + 1}`,
				...(cursor === null ? {} : { cursor }),
			});
			const page: Got<Static<typeof ActivityPage>> = await this.#get(`/v1/tickets?${query}`, isActivityPage, deadline);
			if (!page.ok) return page;
			for (const ticket of page.data.items) {
				const at = Date.parse(ticket.updatedAt);
				if (at >= until) continue;
				if (at < since) return { ok: true, data: { tickets, more: false } };
				if (tickets.length === MAX_ACTIVITY_TICKETS) return { ok: true, data: { tickets, more: true } };
				tickets.push(activityTicket(ticket, this.#redact));
			}
			cursor = page.data.nextCursor;
		} while (cursor !== null);
		return { ok: true, data: { tickets, more: false } };
	}

	/** GET one fixed route on the factory's origin, with the token, following no redirect, by `deadline`. */
	async #get<T>(route: string, check: (value: unknown) => value is T, deadline: AbortSignal): Promise<Got<T>> {
		const sent = await this.#send(route, "application/json", deadline);
		if (!sent.ok) return sent;
		const response = sent.data;
		let body: string;
		try {
			body = await response.text();
		} catch {
			this.#missed(deadline);
			return unreachable(deadline.aborted ? TOO_LATE : "the factory's answer broke off");
		}
		if (response.status < 200 || response.status >= 300) {
			return { ok: false, failure: problemOf(response.status, body) };
		}
		const data = parseJson(body, check);
		if (data === undefined) {
			return { ok: false, failure: { kind: "factory_error", type: "unexpected_response", status: response.status } };
		}
		return { ok: true, data };
	}

	/**
	 * Send a GET (or, with `post`, a POST with a JSON body and an idempotency key) for one fixed route on the factory's
	 * origin, with the token only in `Authorization`, following no redirect, straight to a loopback address over
	 * plaintext. Every request to the factory goes through here.
	 */
	async #send(
		route: string,
		accept: string,
		deadline: AbortSignal,
		{ answerReaches = true, post }: { answerReaches?: boolean; post?: Post } = {},
	): Promise<Got<Response>> {
		const token = this.#token;
		if (token === undefined) return refused(`no factory token configured. ${MAKE_A_TOKEN}`);
		if (deadline.aborted) return unreachable(TOO_LATE);
		const url = new URL(route, this.#url);
		if (url.origin !== this.#url.origin) return refused("route leaves the factory's origin");
		// The token goes only in the Authorization header. A route can hold what the factory answered (a cursor), so one
		// that would carry the token anywhere else is never sent.
		if (urlHoldsSecret(url.href, token)) {
			return { ok: false, failure: { kind: "factory_error", type: "unexpected_response", status: 200 } };
		}
		let response: Response;
		try {
			const init: RequestInit & { dispatcher?: Dispatcher } = {
				...(post === undefined
					? { method: "GET", headers: { authorization: `Bearer ${token}`, accept } }
					: {
							method: "POST",
							headers: {
								authorization: `Bearer ${token}`,
								accept,
								"content-type": "application/json",
								"idempotency-key": post.idempotencyKey,
								"x-factory-on-behalf-of": ON_BEHALF_OF,
							},
							body: JSON.stringify(post.body),
						}),
				redirect: "manual",
				signal: deadline,
				...(url.protocol === "http:" ? { dispatcher: directAgent() } : {}),
			};
			response = await this.#fetch(url, init);
		} catch {
			this.#missed(deadline);
			return unreachable(deadline.aborted ? TOO_LATE : "can't connect to the factory");
		}
		if (answerReaches) this.#reached(true);
		return { ok: true, data: response };
	}
}

/** A failed answer as a failure: only the problem's `type` and `status`, when it looks like one. */
function problemOf(status: number, body: string): ReadFailure {
	const problem = parseJson(body, Problem.check);
	if (problem !== undefined && PROBLEM_TYPE.test(problem.type)) {
		return { kind: "factory_error", type: problem.type, status: problem.status };
	}
	return { kind: "factory_error", type: "unexpected_response", status };
}

const noView = (failure: ReadFailure): ViewRead => ({
	ok: false,
	retry: failure.kind !== "refused",
	why: failureText(failure),
});

/** A ticket as {@link judge} takes it, with the attention items its detail gave. */
const stateOf = (ticket: Static<typeof Ticket>, attention: Static<typeof Attention>[]) => ({
	data: { ticket },
	attention: attention.map(({ id, kind, status }) => ({ id, kind, status })),
});

const TOO_LATE = "the factory didn't answer in time";

const TICKET_PARAM = "ticket must be a ticket key (<slug>-<hash8>) or a ref (owner/repo#n)";

/** A read's failure as a run's: the bridge itself is never unreachable to itself. */
function runFailure(failure: ReadFailure): RunFailure {
	return failure.kind === "bridge_unreachable" ? { kind: "factory_unreachable", detail: failure.detail } : failure;
}

/**
 * A ticket key as the bridge takes it from Otto: `<slug>-<hash8>`, lower-case letters, digits and hyphens only, so never
 * a path, a query or anything else. The factory cuts a slug at 48 characters after trimming it, so a slug may end in a
 * hyphen, and the key then has two before its hash.
 */
const TICKET_KEY = /^[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/;
const isTicketKey = (key: string) => key.length <= 200 && TICKET_KEY.test(key);
/** The runs the ticket read gives: the latest few. */
const MAX_RUNS = 10;
const MAX_RUN_PAGES = 5;
/** The most times a ticket's detail is read for one event, when views keep overlapping it. */
const MAX_DETAIL_READS = 3;
/** The tickets the activity read gives: the last updated. */
export const MAX_ACTIVITY_TICKETS = 50;
/** A ref the factory has no ticket for answers as the factory does for an unknown key. */
const NO_SUCH_TICKET: { ok: false; failure: ReadFailure } = {
	ok: false,
	failure: { kind: "factory_error", type: "ticket_not_found", status: 404 },
};
const isNotFound = (got: Got<unknown>) =>
	!got.ok && got.failure.kind === "factory_error" && got.failure.type === "ticket_not_found";
/** A ticket's detail that can't be ordered against the views: each time it was read, one overlapped it. */
const OVERLAPPED_TICKET: { ok: false; failure: ReadFailure } = {
	ok: false,
	failure: { kind: "factory_error", type: "unexpected_response", status: 200 },
};
/** A ticket's two reads disagree on whether it exists: a 404 that can't be taken at its word. */
const TORN_TICKET: { ok: false; failure: ReadFailure } = {
	ok: false,
	failure: { kind: "factory_error", type: "unexpected_response", status: 404 },
};

/**
 * `params` as an object of strings with only the `allowed` names (each `required` one present), or undefined when it is
 * anything else. A missing `params` is an empty object.
 */
function onlyParams(params: unknown, allowed: string[], required: string[]): Record<string, string> | undefined {
	const given = params ?? {};
	if (typeof given !== "object" || Array.isArray(given)) return undefined;
	const entries = Object.entries(given);
	if (entries.some(([name, value]) => !allowed.includes(name) || typeof value !== "string")) return undefined;
	if (required.some((name) => !Object.hasOwn(given, name))) return undefined;
	return Object.fromEntries(entries) as Record<string, string>;
}

const isReadName = (name: string): name is ReadName => (READ_NAMES as readonly string[]).includes(name);
const isEmpty = (params: unknown) =>
	params === undefined ||
	(typeof params === "object" && params !== null && !Array.isArray(params) && Object.keys(params).length === 0);
const refused = (reason: string): { ok: false; failure: ReadFailure } => ({
	ok: false,
	failure: { kind: "refused", reason },
});
const unreachable = (detail: string): { ok: false; failure: ReadFailure } => ({
	ok: false,
	failure: { kind: "factory_unreachable", detail },
});

/**
 * An `owner/repo#n` ticket ref, the only `displayRef` that crosses the link. Anything else (a local JSON ticket's ref can
 * be a path) is left out. GitHub owners are letters, digits and dashes; repos add `.` and `_`, but are never `.`/`..`.
 */
const TICKET_REF = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}#)[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$/;

/** Whether `ref` is an `owner/repo#n` ref, and still one as sent: redaction (it holds the token) would leave it whole. */
const isTicketRef = (ref: string, redact: (text: string) => string) => TICKET_REF.test(ref) && redact(ref) === ref;

function tokenRedactor(token: string | undefined): (text: string) => string {
	const redactor = new Redactor();
	redactor.add(token);
	return redactor.redact;
}

// The projections are allowlists: each names the fields that cross the link, and nothing else of the factory's answer
// does. Free text (title, status reason, progress label, task) is the factory's own, passed on as untrusted text.
const ticketBrief = (ticket: Static<typeof Ticket>, redact: (text: string) => string): TicketBrief => ({
	key: ticket.key,
	...(isTicketRef(ticket.displayRef, redact) ? { displayRef: ticket.displayRef } : {}),
	title: ticket.title,
	stage: ticket.stage,
	status: ticket.status,
	statusReason: ticket.statusReason,
	needsUser: ticket.needsUser,
	progress: {
		done: ticket.progress.done,
		total: ticket.progress.total,
		current: ticket.progress.current?.label ?? null,
	},
	updatedAt: ticket.updatedAt,
});

const activityTicket = (ticket: Static<typeof ActivityItem>, redact: (text: string) => string): ActivityTicket => {
	const { progress: _progress, ...brief } = ticketBrief(ticket, redact);
	return { ...brief, finishedAt: ticket.finishedAt, pullRequest: ticket.pullRequest?.state ?? null };
};

/**
 * A run ID that crosses the link: opaque letters, digits, `_` and `-` (the factory's are UUIDs). Anything else, such as
 * a path, is left out.
 */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const runBrief = (run: Static<typeof Run>): RunBrief => ({
	...(RUN_ID.test(run.id) ? { id: run.id } : {}),
	stage: run.stage,
	task: run.task,
	status: run.status,
	outcomeKind: run.outcomeKind,
	round: run.round,
	startedAt: run.startedAt,
	endedAt: run.endedAt,
});

/** The running agents to compare, by what the view tells of each and its run: neither their order nor their activity. */
const agentSet = (agents: Static<typeof Agent>[]): string[] =>
	agents.map((agent) => JSON.stringify([agent.runId, agentBrief(agent)])).toSorted();

const agentBrief = (agent: Static<typeof Agent>): AgentBrief => ({
	...(RUN_ID.test(agent.runId) ? { runId: agent.runId } : {}),
	ticket: agent.ticket,
	stage: agent.stage,
	task: agent.task,
	model: agent.model,
	startedAt: agent.startedAt,
});
