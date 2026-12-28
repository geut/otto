// A fake GitHub REST API on 127.0.0.1 for the e2e tests: it records every request (method, path, headers, body)
// and serves canned JSON by route: a path (a GET) or `<method> <path>`. A route set without a query answers any query that
// isn't set itself, as for a search: the test checks the query it was sent. Anything not set answers 404, as GitHub does
// for what a token can't see.
// Given a GitHub App, it also mints installation tokens for a JWT signed by that App, and every other route then takes
// only those tokens.
import { type KeyObject, verify } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";

export type GitHubRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	/** The JSON body; undefined when there was none. */
	readonly body: unknown;
};

/** A GitHub App and its one installation, which a test may change as it goes. */
export type FakeGitHubApp = {
	appId: string;
	/** Undefined once uninstalled. */
	installationId: string | undefined;
	publicKey: KeyObject;
	/** The account it is installed on. */
	owner: string;
	/** The names of that account's repositories it is installed on. */
	repos: string[];
	/** How long each token minted from now on lasts. */
	tokenLifeMs: number;
};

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
	/** Answer a route so from now on. A function makes the answer from the requests so far, that one last. */
	set(route: string, answer: GitHubAnswer | ((requests: readonly GitHubRequest[]) => GitHubAnswer)): void;
	/** Answer the route's next request so, once, before what is set. */
	next(route: string, answer: GitHubAnswer): void;
	/** Every installation token minted. */
	readonly tokens: readonly string[];
	/** End every token minted so far. */
	revokeTokens(): void;
	stop(): Promise<void>;
};

/** Whether `jwt` is one GitHub takes for this App: signed by its key, issued in the past, for 10 minutes at most. */
function isAppJwt(jwt: string, app: FakeGitHubApp): boolean {
	const [header = "", payload = "", signature = ""] = jwt.split(".");
	const signed = Buffer.from(`${header}.${payload}`);
	if (!verify("RSA-SHA256", signed, app.publicKey, Buffer.from(signature, "base64url"))) return false;
	const { iss, iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
	const now = Date.now() / 1000;
	return String(iss) === app.appId && iat <= now && exp > now && exp - iat <= 600;
}

export async function startFakeGitHub(app?: FakeGitHubApp): Promise<FakeGitHub> {
	const answers = new Map<string, Parameters<FakeGitHub["set"]>[1]>();
	const queued = new Map<string, GitHubAnswer[]>();
	const keyOf = (route: string) => (route.startsWith("/") ? `GET ${route}` : route);
	const requests: GitHubRequest[] = [];
	const tokens: string[] = [];
	/** The current tokens, with when each expires. */
	const current = new Map<string, number>();

	/** The installation (a GET), or a new token for it (a POST to its `access_tokens`). */
	const installationAnswer = (
		app: FakeGitHubApp,
		installationId: string,
		bearer: string,
		minting: boolean,
		body: unknown,
	): GitHubAnswer => {
		if (!isAppJwt(bearer, app)) return { status: 401, body: { message: "A JSON web token could not be decoded" } };
		if (installationId !== app.installationId) return { status: 404, body: { message: "Not Found" } };
		if (!minting) return { body: { id: Number(installationId), account: { login: app.owner } } };
		// Bare names, as GitHub takes them: they can only be the installation's own account's.
		const { repositories } = body as { repositories: string[] };
		if (!repositories.every((repo) => app.repos.includes(repo))) {
			return { status: 422, body: { message: "There is at least one repository that is not accessible" } };
		}
		const token = `ghs_installation${tokens.length + 1}_0123456789abcdefghij`;
		const expiresAt = Date.now() + app.tokenLifeMs;
		tokens.push(token);
		current.set(token, expiresAt);
		return { status: 201, body: { token, expires_at: new Date(expiresAt).toISOString() } };
	};

	const server = createServer(async (request, response) => {
		const path = request.url ?? "/";
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		const text = Buffer.concat(chunks).toString();
		const body: unknown = text === "" ? undefined : JSON.parse(text);
		requests.push({ method: request.method ?? "", path, headers: request.headers, body });
		const bearer = (request.headers.authorization ?? "").replace("Bearer ", "");
		const [, installation, tokenRoute] = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path) ?? [];
		const minting = tokenRoute !== undefined;
		const route = `${request.method} ${path}`;
		let answer: GitHubAnswer = { status: 404, body: { message: "Not Found" } };
		if (app !== undefined && installation !== undefined && request.method === (minting ? "POST" : "GET")) {
			answer = installationAnswer(app, installation, bearer, minting, body);
		} else if (app !== undefined && (current.get(bearer) ?? 0) <= Date.now()) {
			answer = { status: 401, body: { message: "Bad credentials" } };
		} else {
			const set = answers.get(route) ?? answers.get(route.replace(/\?.*$/, ""));
			answer = queued.get(route)?.shift() ?? (typeof set === "function" ? set(requests) : set) ?? answer;
		}
		if (answer.hang) return;
		response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
		response.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		set: (route, answer) => answers.set(keyOf(route), answer),
		next: (route, answer) => queued.set(keyOf(route), [...(queued.get(keyOf(route)) ?? []), answer]),
		tokens,
		revokeTokens: () => current.clear(),
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
