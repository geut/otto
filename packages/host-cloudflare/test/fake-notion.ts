// A fake Notion REST API on 127.0.0.1 for the e2e tests: it records every request (method, path, headers, body) and
// serves canned JSON by route: a path with its query (any method), or `<method> <path>`, which comes first. Anything not
// set answers Notion's 404 `object_not_found`, as Notion does for a page not shared with the integration.
import { createServer, type IncomingHttpHeaders } from "node:http";

export type NotionRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
};

export type NotionAnswer = {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	/** Never answer: Notion not answering. */
	readonly hang?: boolean;
};

export type FakeNotion = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly requests: NotionRequest[];
	/** An answer can depend on the requests so far, this one included. */
	set(route: string, answer: NotionAnswer | ((requests: readonly NotionRequest[]) => NotionAnswer)): void;
	/** Answer the route's next request so, once, before what is set. */
	next(route: string, answer: NotionAnswer): void;
	stop(): Promise<void>;
};

const NOT_FOUND: NotionAnswer = {
	status: 404,
	body: {
		object: "error",
		status: 404,
		code: "object_not_found",
		message: "Could not find page. Make sure the relevant pages and databases are shared with your connection.",
	},
};

export async function startFakeNotion(): Promise<FakeNotion> {
	const answers = new Map<string, Parameters<FakeNotion["set"]>[1]>();
	const queued = new Map<string, NotionAnswer[]>();
	const requests: NotionRequest[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const path = request.url ?? "/";
			requests.push({
				method: request.method ?? "",
				path,
				headers: request.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			});
			const route = `${request.method} ${path}`;
			const set = answers.get(route) ?? answers.get(path) ?? NOT_FOUND;
			const answer =
				queued.get(route)?.shift() ?? queued.get(path)?.shift() ?? (typeof set === "function" ? set(requests) : set);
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
		set: (route, answer) => answers.set(route, answer),
		next: (route, answer) => queued.set(route, [...(queued.get(route) ?? []), answer]),
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
