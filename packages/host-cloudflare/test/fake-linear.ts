// A fake Linear on 127.0.0.1 for the e2e tests: `/oauth/token` and `/graphql`, recording every request (method, path,
// headers, body). Each endpoint answers from its script in turn, then its default. By default it grants `lin_oauth_...`
// tokens, a new one each time. A GraphQL read with one of them is answered by its document's top field: `issue` and
// `project` get what was set for the `id` variable, or Linear's error for one that doesn't exist or isn't visible (HTTP
// 200, `INPUT_ERROR`, as Linear answers); a search gets what was set for its `term`, or no matches.
import { createServer, type IncomingHttpHeaders } from "node:http";

export type LinearRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
};

export type LinearAnswer = {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	/** Never answer: Linear not answering. */
	readonly hang?: boolean;
};

export type LinearField = "issue" | "project" | "searchIssues" | "searchProjects";

export type FakeLinear = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly requests: LinearRequest[];
	/** Every token granted by default, in order. */
	readonly tokens: string[];
	/** The ticket a read with this `id` variable gets. */
	set(id: string, issue: unknown): void;
	/** What a document with this top field gets for this `id` or `term` variable. */
	setFor(field: LinearField, variable: string, value: unknown): void;
	/** The next answers at `path`, in turn, before its default. */
	script(path: "/oauth/token" | "/graphql", ...answers: LinearAnswer[]): void;
	/** What the default grant says, over `expires_in: 2591999` and `scope: "read"`. */
	grant(over: Record<string, unknown>): void;
	stop(): Promise<void>;
};

const errorBody = (code: string, statusCode: number, path?: string[]) => ({
	errors: [{ message: "Linear's own words.", path, extensions: { code, statusCode, userError: true } }],
	data: null,
});
export const UNAUTHENTICATED: LinearAnswer = { status: 401, body: errorBody("AUTHENTICATION_ERROR", 401) };

export async function startFakeLinear(): Promise<FakeLinear> {
	const answers = new Map<string, unknown>();
	const scripts = new Map<string, LinearAnswer[]>();
	const requests: LinearRequest[] = [];
	const tokens: string[] = [];
	let granted: Record<string, unknown> = {};

	const defaults = (request: LinearRequest): LinearAnswer => {
		if (request.path === "/oauth/token") {
			const token = `lin_oauth_FAKEtokenFAKEtoken${String(tokens.length + 1).padStart(4, "0")}`;
			tokens.push(token);
			return {
				body: { access_token: token, token_type: "Bearer", expires_in: 2591999, scope: "read", ...granted },
			};
		}
		if (request.path !== "/graphql") return { status: 404, body: {} };
		if (!tokens.some((token) => request.headers.authorization === `Bearer ${token}`)) return UNAUTHENTICATED;
		const { query, variables } = JSON.parse(request.body) as {
			query: string;
			variables: { id?: string; term?: string };
		};
		const field = /^query \w+\([^)]*\) \{\s*(\w+)\(/.exec(query)?.[1] ?? "";
		const value = answers.get(`${field} ${variables.id ?? variables.term}`);
		if (value !== undefined) return { body: { data: { [field]: value } } };
		if (field.startsWith("search")) {
			return { body: { data: { [field]: { nodes: [], pageInfo: { hasNextPage: false } } } } };
		}
		return { body: errorBody("INPUT_ERROR", 400, [field]) };
	};

	const server = createServer((incoming, response) => {
		const chunks: Buffer[] = [];
		incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
		incoming.on("end", () => {
			const request: LinearRequest = {
				method: incoming.method ?? "",
				path: incoming.url ?? "/",
				headers: incoming.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(request);
			const answer = scripts.get(request.path)?.shift() ?? defaults(request);
			if (answer.hang) return;
			response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
			response.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		tokens,
		set: (id, issue) => answers.set(`issue ${id}`, issue),
		setFor: (field, variable, value) => answers.set(`${field} ${variable}`, value),
		script: (path, ...next) => scripts.set(path, [...(scripts.get(path) ?? []), ...next]),
		grant: (over) => {
			granted = over;
		},
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
