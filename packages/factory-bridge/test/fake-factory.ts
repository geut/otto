// A fake factory API on 127.0.0.1: it checks the bearer token, records every request, and serves canned JSON by path.
// The bridge's unit and e2e tests use it, and so can the host's e2e test (import it from this file). It can be stopped,
// to play a factory that is down.
import { createServer, type IncomingHttpHeaders } from "node:http";

export type FactoryRequest = {
	readonly method: string;
	/** The path with its query, as sent. */
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
};

export type CannedAnswer = {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	/** Answer only after this long. */
	readonly delayMs?: number;
};

export type FakeFactory = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly token: string;
	/** Every request received, in order. */
	readonly requests: FactoryRequest[];
	/** Answer `path` (with its query, as sent) with this from now on. */
	set(path: string, answer: CannedAnswer): void;
	stop(): Promise<void>;
};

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
		"/v1/me": { body: { name: "otto", onBehalfOf: null, scope: "read" } },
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

/** Start a fake factory. Requests without `Authorization: Bearer <token>` get a 401 problem. */
export async function startFakeFactory(
	options: { token?: string; answers?: Record<string, CannedAnswer> } = {},
): Promise<FakeFactory> {
	const token = options.token ?? FACTORY_TOKEN;
	const answers = new Map(Object.entries(options.answers ?? defaultAnswers()));
	const requests: FactoryRequest[] = [];
	const server = createServer((req, res) => {
		const path = req.url ?? "/";
		requests.push({ method: req.method ?? "", path, headers: req.headers });
		req.resume();
		const answer =
			req.headers.authorization !== `Bearer ${token}`
				? problem(401, "unauthorized", "A valid bearer token is required.")
				: req.method !== "GET"
					? problem(405, "method_not_allowed", "Method not allowed.")
					: (answers.get(path) ??
						(/^\/v1\/tickets\/[^/?]+(?:\/runs)?(?:\?|$)/.test(path)
							? problem(404, "ticket_not_found", "Ticket not found.")
							: /^\/v1\/tickets\?/.test(path)
								? { body: { items: [], nextCursor: null } }
								: problem(404, "not_found", "Not found.")));
		const respond = () => {
			res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
			res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
		};
		if (answer.delayMs === undefined) respond();
		else setTimeout(respond, answer.delayMs);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		token,
		requests,
		set: (path, answer) => void answers.set(path, answer),
		stop: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
