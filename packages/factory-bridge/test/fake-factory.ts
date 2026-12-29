// A fake factory API on 127.0.0.1: it checks the bearer token, records every request, and serves canned JSON by path.
// The bridge's unit and e2e tests use it, and so can the host's e2e test (import it from this file). It can be stopped,
// to play a factory that is down. Its event stream (`GET /v1/events`) serves the events a test emits, as the factory's
// does: `: from revision N` first, `id`/`event`/`data` per event, `since` or `Last-Event-ID` to resume, and heartbeat
// comments; a test can drop or stall its open streams. Its act routes (`POST /v1/tickets/{key}/replies`, `/retries`,
// `POST /v1/tickets`) answer `202 {message, revision, ticket}` or a problem, need scope `act`, record the command with
// its actor (client `otto`, on behalf of the `x-factory-on-behalf-of` header), and answer a repeated `idempotency-key`
// with its first result.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";

export type FactoryRequest = {
	readonly method: string;
	/** The path with its query, as sent. */
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	/** The body, as sent (empty for a GET). */
	readonly body: string;
};

/** A command the fake factory accepted, as it records it. */
export type FactoryCommand = {
	readonly kind: "reply" | "retry" | "start";
	readonly ticket: string;
	readonly body: unknown;
	readonly actor: { readonly client: string; readonly onBehalfOf: string | null };
	readonly idempotencyKey: string | null;
	readonly revision: number;
};

export type CannedAnswer = {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	/** Answer only after this long. */
	readonly delayMs?: number;
	/** Close the connection instead of answering: a factory that can't be reached for this route. */
	readonly destroy?: boolean;
	/** Send the status and headers, then nothing more, never ending the answer. */
	readonly hang?: boolean;
};

/** One event of the factory's stream: `data` is its `EventPayload`, or any text to play a malformed one. */
export type FactoryEvent = { readonly revision: number; readonly kind: string; readonly data: unknown };

export type FakeFactory = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly token: string;
	/** Every request received, in order. */
	readonly requests: FactoryRequest[];
	/** Every request but those for the event stream, which `otto link` holds open whenever it has a token. */
	readonly reads: FactoryRequest[];
	/** Every command accepted, once each (a repeated idempotency key isn't applied again). */
	readonly commands: FactoryCommand[];
	/** Answer `path` (with its query, as sent) with this from now on; a POST route is keyed `POST <path>`. */
	set(path: string, answer: CannedAnswer): void;
	/**
	 * List these tickets on `GET /v1/tickets?status=all` (without a `ref`) from now on, as the factory does: the last
	 * updated first, `limit` at a time (at most `pageSize`), with a cursor to the next page.
	 */
	listTickets(tickets: ReadonlyArray<{ readonly updatedAt: string }>, pageSize?: number): void;
	/**
	 * The factory's open tickets from now on, on `GET /v1/tickets?status=open`, `limit` at a time (at most `pageSize`)
	 * with a cursor to the next page. A ticket served by {@link setTicket} is best listed with the same fields.
	 */
	listOpen(tickets: ReadonlyArray<{ readonly updatedAt: string }>, pageSize?: number): void;
	/** Answer `path` as the factory would again (for `/v1/events`, its stream). */
	unset(path: string): void;
	/**
	 * Keep every GET of `path` (with its query, as sent) waiting, on the record in `requests`, until the returned function
	 * is called. Each then gets what `path` answers at that moment, not when it was asked: two reads sent together can be
	 * answered from before and after a change.
	 */
	hold(path: string): () => void;
	/**
	 * Emit an event on the stream, at the next revision (or `revision`), to every open stream. `ticket` is the ticket key
	 * (null for a `card`); `data` overrides the whole payload. Returns its revision.
	 */
	emit(kind: string, ticket: string | null, options?: { data?: unknown; revision?: number }): number;
	/** Every event emitted so far. */
	readonly events: FactoryEvent[];
	/** How many event streams are open (and not stalled). */
	readonly streams: number;
	/** Send a heartbeat comment on every open stream. */
	heartbeat(): void;
	/** Close every open event stream. */
	dropStreams(): void;
	/** Stop writing to every open event stream, leaving it open: a laptop that slept. */
	stallStreams(): void;
	stop(): Promise<void>;
};

/** What a ticket-bearing event carries, as the factory sends it. */
export const eventPayload = (ticket: string | null, card: string | null = null) => ({
	actor: null,
	card,
	run: null,
	task: null,
	ticket,
});

export const FACTORY_TOKEN = "fct_otto-test-token-0123456789abcdef";

const problem = (status: number, type: string, title: string): CannedAnswer => ({
	status,
	headers: { "content-type": "application/problem+json" },
	body: { type, title, status },
});

/** The paused ticket the fake factory knows besides the open one: by key, by ref, its runs. */
export const PAUSED_KEY = "geut-otto-9-0badc0de";
export const PAUSED_REF = "geut/otto#9";
/** A run ID that is a path: the bridge leaves it out. */
export const PATH_RUN_ID = "/home/owner/factory/.factory/runs/run-9z";
export const SESSION_FILE = "/home/owner/factory/.factory/sessions/geut-otto-9-0badc0de/work-02.jsonl";

const pausedTicket = {
	createdAt: "2026-12-12T09:00:00.000Z",
	displayRef: PAUSED_REF,
	execution: 1,
	finishedAt: null,
	id: "github:github.com:I_kwPAUSED",
	key: PAUSED_KEY,
	needsUser: true,
	progress: {
		current: { detail: null, label: "02/03 Wire the dashboard", step: "work" },
		done: 1,
		next: null,
		total: 3,
	},
	pullRequest: null,
	sourceRef: "https://github.com/geut/otto/issues/9",
	stage: "work",
	startedBy: null,
	status: "waiting_for_user",
	statusReason: "The agent asked a question.",
	title: "Show the factory on a dashboard",
	trackerWarnings: [],
	updatedAt: "2026-12-13T09:30:00.000Z",
};

/** A ticket as the factory lists it, with `fields` over the paused one's. */
export const ticketSummary = (key: string, updatedAt: string, fields: Record<string, unknown> = {}) => ({
	...pausedTicket,
	key,
	updatedAt,
	...fields,
});

const run = (id: string, task: string, outcomeKind: string, endedAt: string | null) => ({
	activity: "Reading /home/owner/factory/src/dashboard.ts",
	endedAt,
	id,
	model: "anthropic/claude-opus-5-5",
	outcome: "Waiting for you: see /home/owner/factory/notes.md",
	outcomeKind,
	purpose: "initial",
	review: null,
	round: 1,
	sequence: 1,
	sessionFile: SESSION_FILE,
	stage: "work",
	startedAt: "2026-12-13T08:00:00.000Z",
	status: "terminal",
	task,
	terminalKind: null,
	thinking: "high",
	ticket: PAUSED_KEY,
	usage: null,
	validation: null,
});

/**
 * What a quiet factory answers: one open ticket, one running agent, the `otto` read client, a paused ticket (by key and
 * by ref, with its runs) and the factory's stats. An unknown ticket key is `ticket_not_found`; an unknown ref finds none.
 */
export function defaultAnswers(): Record<string, CannedAnswer> {
	return {
		[`/v1/tickets/${PAUSED_KEY}`]: {
			body: {
				...pausedTicket,
				attention: [
					{
						id: "a1",
						kind: "agent_question",
						question: "Should the dashboard show costs in USD or in tokens?",
						replies: [],
						runId: "run-9b",
						status: "open",
					},
					{
						id: "a0",
						kind: "policy_limit",
						question: "The run hit its cost limit.",
						replies: [{ text: "go on" }],
						runId: null,
						status: "resolved",
					},
				],
				controllerStep: null,
				source: null,
				tasks: [],
				usage: { costUsd: 1.5 },
			},
		},
		[`/v1/tickets/${PAUSED_KEY}/runs?limit=200`]: {
			body: {
				items: [
					run(PATH_RUN_ID, "00-task-plan", "planned", "2026-12-13T08:05:00.000Z"),
					run("run-9a", "01-task-api", "ready_for_review", "2026-12-13T08:40:00.000Z"),
					run("run-9b", "02-task-dashboard", "waiting_for_user", null),
				],
				nextCursor: null,
			},
		},
		[`/v1/tickets?${new URLSearchParams({ ref: PAUSED_REF, status: "all" })}`]: {
			body: { items: [pausedTicket], nextCursor: null },
		},
		"/v1/stats/summary": {
			body: {
				definitions: "stats.v1",
				factoryId: "c40dd441-f168-40f2-b71e-48d94e3f9de6",
				factoryVersions: ["0.6.12+90ae0a6"],
				costUsd: 110.00177,
				externalReviewRounds: { bot: 0, changesRequested: 0, commented: 0, distribution: {}, human: 0, median: null },
				followUpCommits: 1,
				handedOff: 4,
				interventions: { limitPauses: 3, manualCompletes: 0, manualRetries: 2, questions: 2, replies: 6, stops: 1 },
				medianMs: { factory: 6489801, handoffToMerge: null, lead: null, waiting: 1705228 },
				mergeRate: 0.75,
				neededAPerson: 5,
				outcomes: { abandoned: 0, cancelled: 1, merged: 3, open: 7, unknown: 0 },
				started: 11,
				tokens: 143020151,
				workValidation: { ranMs: 0, requested: 0, reused: 0, reusedMs: 0, submissions: 46 },
			},
		},
		"/v1/me": { body: { name: "otto", onBehalfOf: null, scope: "act" } },
		"/v1/tickets?status=open": {
			body: {
				items: [
					{
						createdAt: "2026-12-13T10:00:00.000Z",
						displayRef: "geut/otto#7",
						execution: 1,
						finishedAt: null,
						id: "t1",
						key: "geut-otto-7-ab6b5d15",
						needsUser: false,
						progress: { current: { label: "01/05 Bridge proxy", step: "work" }, done: 0, next: null, total: 5 },
						pullRequest: null,
						sourceRef: "geut/otto#7",
						stage: "work",
						startedBy: { client: "dashboard", onBehalfOf: null },
						status: "active",
						statusReason: null,
						title: "Otto knows the factory's state",
						trackerWarnings: [],
						updatedAt: "2026-12-13T11:00:00.000Z",
					},
				],
				nextCursor: null,
			},
		},
		"/v1/agents": {
			body: {
				items: [
					{
						activity: "Writing the proxy",
						model: "anthropic/claude-opus-5-5",
						paneName: "work-01",
						runId: "run-1",
						sessionFile: "/home/owner/factory/.factory/sessions/geut-otto-7-ab6b5d15/work-01.jsonl",
						stage: "work",
						startedAt: "2026-12-13T10:30:00.000Z",
						task: "01-task-bridge-factory-proxy",
						ticket: "geut-otto-7-ab6b5d15",
					},
				],
			},
		},
	};
}

/** The tickets the fake factory acts on: the paused one (waiting for a reply) and the open one. */
const ACTIONABLE = new Map([
	[PAUSED_KEY, { ref: PAUSED_REF, waiting: true }],
	["geut-otto-7-ab6b5d15", { ref: "geut/otto#7", waiting: false }],
]);

/**
 * Start a fake factory. Requests without `Authorization: Bearer <token>` get a 401 problem. `scope` is the token's
 * (`act` by default): a `read` token gets `insufficient_scope` on the act routes.
 */
export async function startFakeFactory(
	options: { token?: string; answers?: Record<string, CannedAnswer>; port?: number; scope?: "read" | "act" } = {},
): Promise<FakeFactory> {
	const token = options.token ?? FACTORY_TOKEN;
	const scope = options.scope ?? "act";
	const commands: FactoryCommand[] = [];
	/** The first answer to each idempotency key. */
	const firstAnswers = new Map<string, CannedAnswer>();
	let revision = 100;
	/** An act route's answer, as the factory would give it. */
	const act = (path: string, headers: IncomingHttpHeaders, body: string): CannedAnswer => {
		if (scope !== "act") return problem(403, "insufficient_scope", "This route needs scope act.");
		let parsed: unknown;
		try {
			parsed = body === "" ? {} : JSON.parse(body);
		} catch {
			return problem(400, "validation_error", "The request is invalid.");
		}
		const fields = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<string, unknown>;
		const record = (kind: FactoryCommand["kind"], ticket: string, message: string): CannedAnswer => {
			revision += 1;
			const onBehalfOf = headers["x-factory-on-behalf-of"];
			const key = headers["idempotency-key"];
			commands.push({
				kind,
				ticket,
				body: parsed,
				actor: { client: "otto", onBehalfOf: typeof onBehalfOf === "string" ? onBehalfOf : null },
				idempotencyKey: typeof key === "string" ? key : null,
				revision,
			});
			return { status: 202, body: { message, revision, ticket } };
		};
		const route = /^\/v1\/tickets\/([^/?]+)\/(replies|retries)$/.exec(path);
		if (route !== null) {
			const [, key = "", kind] = route;
			const ticket = ACTIONABLE.get(key);
			if (ticket === undefined) return problem(404, "ticket_not_found", "Ticket not found.");
			if (kind === "replies") {
				if (typeof fields.answer !== "string" || fields.answer === "")
					return problem(400, "validation_error", "The request is invalid.");
				if (!ticket.waiting) return problem(409, "not_waiting_for_reply", "The ticket isn't waiting for a reply.");
				return record("reply", key, "Answered the agent; the ticket goes on.");
			}
			return record("retry", key, "Retrying the step that failed.");
		}
		if (path === "/v1/tickets") {
			if (typeof fields.ref !== "string" || fields.ref === "")
				return problem(400, "validation_error", "The request is invalid.");
			const found = [...ACTIONABLE].find(([, ticket]) => ticket.ref === fields.ref);
			const key = found?.[0] ?? `${fields.ref.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-5ca1ab1e`;
			return record("start", key, `Started ticket ${key}.`);
		}
		return problem(404, "not_found", "Not found.");
	};
	let listed: { tickets: ReadonlyArray<{ readonly updatedAt: string }>; pageSize: number } = {
		tickets: [],
		pageSize: 200,
	};
	/** The open tickets a test listed; until then, a `status=open` page of any size is the canned one. */
	let listedOpen: typeof listed | undefined;
	const pageOf = ({ tickets, pageSize }: typeof listed, query: URLSearchParams): CannedAnswer => {
		const start = Number(query.get("cursor") ?? 0);
		const end = start + Math.min(Number(query.get("limit") ?? 50), pageSize);
		const sorted = tickets.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
		return { body: { items: sorted.slice(start, end), nextCursor: end < sorted.length ? `${end}` : null } };
	};
	/** The answer to a GET whose exact path has none: the tickets list, and the stats summary for any window. */
	const answerByRoute = (path: string): CannedAnswer | undefined => {
		const { pathname, searchParams: query } = new URL(path, "http://factory.test");
		if (pathname === "/v1/stats/summary") return answers.get(pathname);
		if (pathname !== "/v1/tickets") return undefined;
		if (query.has("ref")) return { body: { items: [], nextCursor: null } };
		if (query.get("status") === "open") {
			return listedOpen === undefined ? answers.get("/v1/tickets?status=open") : pageOf(listedOpen, query);
		}
		if (query.get("status") !== "all") return { body: { items: [], nextCursor: null } };
		return pageOf(listed, query);
	};
	const answers = new Map(Object.entries(options.answers ?? defaultAnswers()));
	const requests: FactoryRequest[] = [];
	const events: FactoryEvent[] = [];
	const open = new Set<ServerResponse>();
	const stalled = new Set<ServerResponse>();
	const write = (res: ServerResponse, event: FactoryEvent) => {
		const data = typeof event.data === "string" ? event.data : JSON.stringify(event.data);
		res.write(`id: ${event.revision}\nevent: ${event.kind}\ndata: ${data}\n\n`);
	};
	const head = () => events.at(-1)?.revision ?? 0;
	const stream = (req: { headers: IncomingHttpHeaders }, path: string, res: ServerResponse) => {
		const query = new URL(path, "http://factory.test").searchParams;
		const after = query.get("since") ?? req.headers["last-event-id"];
		const since = after === undefined ? undefined : Number(after);
		if (since !== undefined && !(Number.isSafeInteger(since) && since >= 0)) {
			const answer = problem(400, "validation_error", "The request is invalid.");
			res.writeHead(400, { "content-type": "application/problem+json" });
			return res.end(JSON.stringify(answer.body));
		}
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		res.write(`: from revision ${since ?? head()}\n\n`);
		if (since !== undefined) for (const event of events) if (event.revision > since) write(res, event);
		open.add(res);
		res.on("close", () => {
			open.delete(res);
			stalled.delete(res);
		});
	};
	/** What waits on each held path. */
	const held = new Map<string, Array<() => void>>();
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => handle(req, res, Buffer.concat(chunks).toString("utf8")));
	});
	const handle = (req: IncomingMessage, res: ServerResponse, body: string) => {
		const path = req.url ?? "/";
		requests.push({ method: req.method ?? "", path, headers: req.headers, body });
		const waiting = req.method === "GET" ? held.get(path) : undefined;
		if (waiting === undefined) return answerTo(req, res, path, body);
		waiting.push(() => {
			// Given up on meanwhile: nobody is left to answer.
			if (!res.destroyed) answerTo(req, res, path, body);
		});
	};
	const answerTo = (req: IncomingMessage, res: ServerResponse, path: string, body: string) => {
		if (
			req.method === "GET" &&
			req.headers.authorization === `Bearer ${token}` &&
			/^\/v1\/events(?:\?|$)/.test(path) &&
			!answers.has(path)
		) {
			return stream(req, path, res);
		}
		const answer =
			req.headers.authorization !== `Bearer ${token}`
				? problem(401, "unauthorized", "A valid bearer token is required.")
				: req.method === "POST"
					? (answers.get(`POST ${path}`) ?? idempotent(req.headers, () => act(path, req.headers, body)))
					: req.method !== "GET"
						? problem(405, "method_not_allowed", "Method not allowed.")
						: (answers.get(path) ??
							answerByRoute(path) ??
							(/^\/v1\/tickets\/[^/?]+(?:\/runs)?(?:\?|$)/.test(path)
								? problem(404, "ticket_not_found", "Ticket not found.")
								: problem(404, "not_found", "Not found.")));
		const respond = () => {
			if (answer.destroy) return void res.socket?.destroy();
			if (answer.hang) {
				res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
				return void res.flushHeaders();
			}
			res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
			res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
		};
		if (answer.delayMs === undefined) respond();
		else setTimeout(respond, answer.delayMs);
	};
	/** A repeated idempotency key gets its first answer, and nothing is applied again. */
	const idempotent = (headers: IncomingHttpHeaders, answer: () => CannedAnswer): CannedAnswer => {
		const key = headers["idempotency-key"];
		if (typeof key !== "string") return answer();
		const first = firstAnswers.get(key) ?? answer();
		firstAnswers.set(key, first);
		return first;
	};
	// On `port` when given: a factory that comes back where the bridge looks for it.
	await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		token,
		requests,
		commands,
		get reads() {
			return requests.filter(({ path }) => !/^\/v1\/events(?:\?|$)/.test(path));
		},
		set: (path, answer) => void answers.set(path, answer),
		listTickets: (tickets, pageSize = 200) => {
			listed = { tickets, pageSize };
		},
		listOpen: (tickets, pageSize = 200) => {
			listedOpen = { tickets, pageSize };
			answers.delete("/v1/tickets?status=open");
		},
		unset: (path) => void answers.delete(path),
		hold: (path) => {
			const waiting: Array<() => void> = [];
			held.set(path, waiting);
			return () => {
				if (held.get(path) === waiting) held.delete(path);
				for (const answer of waiting.splice(0)) answer();
			};
		},
		emit: (kind, ticket, emitted = {}) => {
			const event = {
				revision: emitted.revision ?? head() + 1,
				kind,
				data: emitted.data ?? eventPayload(ticket, kind === "card" ? `card for ${ticket ?? "a ticket"}` : null),
			};
			events.push(event);
			for (const res of open) if (!stalled.has(res)) write(res, event);
			return event.revision;
		},
		events,
		get streams() {
			return [...open].filter((res) => !stalled.has(res)).length;
		},
		heartbeat: () => {
			for (const res of open) if (!stalled.has(res)) res.write(": keep-alive\n\n");
		},
		dropStreams: () => {
			for (const res of open) res.destroy();
		},
		stallStreams: () => {
			for (const res of open) stalled.add(res);
		},
		stop: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

/** An attention item as the factory gives it. */
export const attentionItem = (id: string, kind: string, status = "open") => ({
	id,
	kind,
	question: `${kind} ${id}?`,
	replies: [],
	runId: null,
	status,
});

/** Make a ticket unreachable by key: both of its reads (its detail and its runs) break off, as when the factory is down. */
export function setTicketUnreachable(factory: Pick<FakeFactory, "set">, key: string): void {
	factory.set(`/v1/tickets/${key}`, { destroy: true });
	factory.set(`/v1/tickets/${key}/runs?limit=200`, { destroy: true });
}

/**
 * Serve a ticket by key, as the factory does, in the given state: its detail (status, attention, `updatedAt`) and no
 * runs; `fields` go over the rest. The event follower refetches it to judge an event.
 */
export function setTicket(
	factory: Pick<FakeFactory, "set">,
	key: string,
	state: {
		status: string;
		attention?: unknown[];
		updatedAt?: string;
		title?: string;
		fields?: Record<string, unknown>;
	},
): void {
	factory.set(`/v1/tickets/${key}`, {
		body: {
			...pausedTicket,
			key,
			displayRef: "geut/otto#8",
			title: state.title ?? `Ticket ${key}`,
			status: state.status,
			needsUser: state.status !== "active",
			updatedAt: state.updatedAt ?? "2026-12-18T10:00:00.000Z",
			attention: state.attention ?? [],
			controllerStep: null,
			source: null,
			tasks: [],
			usage: null,
			...state.fields,
		},
	});
	factory.set(`/v1/tickets/${key}/runs?limit=200`, { body: { items: [], nextCursor: null } });
}
