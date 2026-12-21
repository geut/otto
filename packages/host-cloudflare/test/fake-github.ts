// A fake GitHub REST API on 127.0.0.1 for the e2e tests: it records every request (method, path, headers) and serves
// canned JSON by path with its query. Anything not set answers 404, as GitHub does for what a token can't see.
import { createServer, type IncomingHttpHeaders } from "node:http";

export type GitHubRequest = { readonly method: string; readonly path: string; readonly headers: IncomingHttpHeaders };

export type GitHubAnswer = {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Record<string, string>;
	/** Never answer: GitHub not answering. */
	readonly hang?: boolean;
};

export type FakeGitHub = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly requests: GitHubRequest[];
	set(path: string, answer: GitHubAnswer): void;
	stop(): Promise<void>;
};

export async function startFakeGitHub(): Promise<FakeGitHub> {
	const answers = new Map<string, GitHubAnswer>();
	const requests: GitHubRequest[] = [];
	const server = createServer((request, response) => {
		const path = request.url ?? "/";
		requests.push({ method: request.method ?? "", path, headers: request.headers });
		const answer = answers.get(path) ?? { status: 404, body: { message: "Not Found" } };
		if (answer.hang) return;
		response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
		response.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		set: (path, answer) => answers.set(path, answer),
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
