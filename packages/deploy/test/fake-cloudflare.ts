// A stand-in for the Cloudflare API, enough for setup and teardown: the Zero Trust org, identity providers, service
// tokens, Access apps, and the Workers and custom domains the stand-in wrangler deploys and deletes, in memory. It records every call, and can be told to fail one. `admits` plays Access in front of the
// hostname under the org's mode, as the spike's real run observed it under strict mode: no credentials get the login
// redirect (302), a service token that no Service Auth policy admits gets 401, one that is admitted gets through (101).
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

type Policy = { id?: string; name?: string; decision: string; include: Array<Record<string, Record<string, string>>> };
type App = {
	id: string;
	aud: string;
	name: string;
	type: string;
	domain: string;
	session_duration: string;
	allowed_idps?: string[];
	app_launcher_visible?: boolean;
	policies: Policy[];
};
type Domain = { id: string; hostname: string; service: string; environment: string; zone_id: string };
type Token = { id: string; client_id: string; client_secret: string; name: string; duration: string };

export type Call = { method: string; path: string; body: unknown; authorization: string | undefined };

export async function startFakeCloudflare({
	accountId,
	apiToken,
	org = { auth_domain: "team.cloudflareaccess.com", strict_service_token_auth: true },
	identityProviders = [
		{ id: "idp-github", type: "github", name: "GitHub" },
		{ id: "idp-pin", type: "onetimepin", name: "One-time PIN" },
		{ id: "idp-google", type: "google", name: "Google" },
	],
}: {
	accountId: string;
	apiToken: string;
	org?: Record<string, unknown> | null;
	identityProviders?: Array<{ id: string; type: string; name: string }>;
}) {
	const fake = {
		calls: [] as Call[],
		tokens: new Map<string, Token>(),
		apps: new Map<string, App>(),
		/** Workers by name, and their custom domains by id, as `wrangler deploy --domain` leaves them. */
		workers: new Set<string>(),
		/** The `--var`s each Worker was deployed with (none for a Worker a test adds by hand). */
		workerVars: new Map<string, Record<string, string>>(),
		domains: new Map<string, Domain>(),
		/** Whether `wrangler delete` leaves the Worker's custom-domain record behind (teardown must remove it then). */
		deleteKeepsDomain: true,
		org,
		identityProviders,
		/**
		 * `"POST /access/apps"` and the like: answer that call with a Cloudflare error. With `after`, the call does its work
		 * first and only its answer is lost, as when setup is interrupted between Cloudflare making a thing and saving it.
		 */
		failing: new Map<string, { status: number; code: number; message: string; after?: boolean }>(),
		baseUrl: "",
		/** How Access answers a request to `hostname` with these service-token headers (or none). */
		admits(hostname: string, credentials?: { clientId: string; clientSecret: string }): 302 | 401 | 101 | 404 {
			const app = [...fake.apps.values()].find((a) => a.domain === hostname);
			if (!app) return 404;
			if (!credentials) return 302;
			const token = [...fake.tokens.values()].find(
				(t) => t.client_id === credentials.clientId && t.client_secret === credentials.clientSecret,
			);
			const serviceAuth = app.policies.some(
				(p) => p.decision === "non_identity" && p.include.some((rule) => rule.service_token?.token_id === token?.id),
			);
			if (token && serviceAuth) return 101;
			// Strict mode answers any service token it doesn't admit with 401; without it, Access falls back to the login.
			return fake.org?.strict_service_token_auth ? 401 : 302;
		},
		/**
		 * What the stand-in wrangler does on the account: `deploy` makes the Worker (the deploy config's name, "otto") and
		 * its custom domain, `delete` removes the Worker. `"WRANGLER deploy"` and the like in `failing` make it fail instead.
		 */
		wrangler(args: readonly string[]): boolean {
			const [command] = args;
			fake.calls.push({ method: "WRANGLER", path: command as string, body: { args }, authorization: undefined });
			// With `after`, the command does its work and still fails: as when the Worker went before wrangler deleted it.
			const failure = fake.failing.get(`WRANGLER ${command}`);
			if (failure && !failure.after) return false;
			const flag = (name: string) => args[args.indexOf(name) + 1];
			if (command === "deploy") {
				fake.workers.add("otto");
				fake.workerVars.set(
					"otto",
					Object.fromEntries(
						args.flatMap((arg, i) => (args[i - 1] === "--var" ? [arg.split(/:(.*)/s).slice(0, 2)] : [])),
					),
				);
				const hostname = flag("--domain") as string;
				if (![...fake.domains.values()].some((d) => d.hostname === hostname)) {
					const id = randomUUID();
					fake.domains.set(id, { id, hostname, service: "otto", environment: "production", zone_id: "zone" });
				}
			}
			if (command === "delete") {
				const name = args.includes("--name") ? (flag("--name") as string) : "otto";
				fake.workers.delete(name);
				fake.workerVars.delete(name);
				if (!fake.deleteKeepsDomain) {
					for (const [id, d] of fake.domains) if (d.service === name) fake.domains.delete(id);
				}
			}
			return !failure;
		},
		/** Every call, in order, as "METHOD /path" (the account prefix dropped), or "WRANGLER deploy". */
		trail: () => fake.calls.map((c) => `${c.method} ${c.path}`),
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};

	const prefix = `/client/v4/accounts/${accountId}`;
	const ok = (result: unknown) => ({ success: true, errors: [], messages: [], result });
	const error = (code: number, message: string) => ({ success: false, errors: [{ code, message }], messages: [] });

	const server = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += chunk;
		const body = raw ? JSON.parse(raw) : undefined;
		const url = new URL(request.url ?? "/", "http://fake");
		const send = (status: number, payload: unknown) =>
			response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
		// The stand-in wrangler reports here, so its deploy lands in the same trail as the API calls.
		if (url.pathname === "/__wrangler") {
			const done = fake.wrangler(body.args);
			const call = fake.calls.at(-1) as Call;
			call.body = body;
			return done ? send(200, ok(null)) : send(500, error(10013, `wrangler ${body.args[0]} failed`));
		}
		if (!url.pathname.startsWith(prefix)) return send(404, error(7003, "No route for that URI"));
		const path = url.pathname.slice(prefix.length);
		const method = request.method ?? "GET";
		fake.calls.push({ method, path, body, authorization: request.headers.authorization });
		if (request.headers.authorization !== `Bearer ${apiToken}`) return send(403, error(10000, "Authentication error"));
		const failure =
			fake.failing.get(`${method} ${path}`) ?? fake.failing.get(`${method} ${path.replace(/[^/]+$/, ":id")}`);
		if (failure && !failure.after) return send(failure.status, error(failure.code, failure.message));
		const sendOk = (result: unknown) =>
			failure ? send(failure.status, error(failure.code, failure.message)) : send(200, ok(result));

		const tokenPath = path.match(/^\/access\/service_tokens\/([^/]+)$/);
		const rotatePath = path.match(/^\/access\/service_tokens\/([^/]+)\/rotate$/);
		const appPath = path.match(/^\/access\/apps\/([^/]+)$/);
		const servicePath = path.match(/^\/workers\/services\/([^/]+)$/);
		const domainPath = path.match(/^\/workers\/domains\/([^/]+)$/);
		if (servicePath && method === "GET") {
			const name = decodeURIComponent(servicePath[1] as string);
			return fake.workers.has(name)
				? send(200, ok({ id: name, default_environment: { environment: "production" } }))
				: send(404, error(10090, "This Worker does not exist on your account."));
		}
		const settingsPath = path.match(/^\/workers\/scripts\/([^/]+)\/settings$/);
		if (settingsPath && method === "GET") {
			const name = decodeURIComponent(settingsPath[1] as string);
			if (!fake.workers.has(name)) return send(404, error(10007, "This Worker does not exist on your account."));
			const vars = fake.workerVars.get(name) ?? {};
			return send(
				200,
				ok({ bindings: Object.entries(vars).map(([n, text]) => ({ type: "plain_text", name: n, text })) }),
			);
		}
		if (method === "GET" && path === "/workers/domains") {
			const hostname = url.searchParams.get("hostname");
			return send(200, ok([...fake.domains.values()].filter((d) => hostname === null || d.hostname === hostname)));
		}
		if (domainPath && method === "DELETE") {
			if (!fake.domains.delete(domainPath[1] as string)) return send(404, error(100117, "Domain not found"));
			return sendOk(null);
		}
		if (method === "GET" && path === "/access/organizations") {
			return fake.org ? send(200, ok(fake.org)) : send(404, error(9999, "organization not found"));
		}
		if (method === "GET" && path === "/access/identity_providers") return send(200, ok(fake.identityProviders));
		if (method === "GET" && path === "/access/service_tokens") {
			const name = url.searchParams.get("name");
			const found = [...fake.tokens.values()].filter((t) => name === null || t.name === name);
			return send(200, ok(found.map(({ client_secret: _, ...shown }) => shown)));
		}
		if (method === "GET" && path === "/access/apps") {
			const domain = url.searchParams.get("domain");
			return send(200, ok([...fake.apps.values()].filter((a) => domain === null || a.domain === domain)));
		}
		if (method === "POST" && path === "/access/service_tokens") {
			const token: Token = {
				id: randomUUID(),
				client_id: `${randomUUID().replace(/-/g, "")}.access`,
				client_secret: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
				name: body.name,
				duration: body.duration,
			};
			fake.tokens.set(token.id, token);
			return sendOk(token);
		}
		if (tokenPath && method === "DELETE") {
			if (!fake.tokens.has(tokenPath[1] as string)) return send(404, error(12130, "access.api.error.not_found"));
			fake.tokens.delete(tokenPath[1] as string);
			return sendOk({ id: tokenPath[1] });
		}
		if (tokenPath && method === "GET") {
			const token = fake.tokens.get(tokenPath[1] as string);
			if (!token) return send(404, error(12130, "access.api.error.not_found"));
			const { client_secret: _, ...shown } = token;
			return send(200, ok(shown));
		}
		if (rotatePath && method === "POST") {
			const token = fake.tokens.get(rotatePath[1] as string);
			if (!token) return send(404, error(12130, "access.api.error.not_found"));
			token.client_secret = randomUUID().replace(/-/g, "");
			return send(200, ok(token));
		}
		if (method === "POST" && path === "/access/apps") {
			const app: App = {
				...body,
				id: randomUUID(),
				aud: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
				policies: body.policies.map((p: Policy) => ({ ...p, id: randomUUID() })),
			};
			fake.apps.set(app.id, app);
			return sendOk(app);
		}
		if (appPath) {
			const app = fake.apps.get(appPath[1] as string);
			if (!app) return send(404, error(12130, "access.api.error.not_found"));
			if (method === "GET") return send(200, ok(app));
			if (method === "DELETE") {
				fake.apps.delete(app.id);
				return sendOk({ id: app.id });
			}
			if (method === "PUT") {
				const updated: App = {
					...body,
					id: app.id,
					aud: app.aud,
					policies: body.policies.map((p: Policy) => ({ ...p, id: randomUUID() })),
				};
				fake.apps.set(app.id, updated);
				return send(200, ok(updated));
			}
		}
		return send(404, error(7003, `No route for ${method} ${path}`));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	fake.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/client/v4`;
	return fake;
}
