// A stand-in for Cloudflare Access in front of `wrangler dev`: it serves the team's key set at
// `/cdn-cgi/access/certs`, mints JWTs signed with its own key, and forwards requests (WebSocket upgrades included)
// to Otto with a JWT for the caller: a service token's holder when the request presents one Access knows and hasn't
// revoked (a wrong or revoked one gets 401, as under strict mode), otherwise whoever `login` says is logged in, or the
// browser's login cookie while it lasts.
//
// Without any of these, Access answers 302 to its login page, as the real one does (upgrades too). The login page is on
// another origin (`localhost` for `127.0.0.1`), as the team's domain is: it logs in whoever `loginAs` says and sends the
// browser to `/cdn-cgi/access/authorized` on the app's host, which sets the `CF_Authorization` cookie there and sends
// it back where it was going.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

export type MintOptions = Partial<{ key: Key; issuer: string; audience: string; exp: number }>;

export async function startFakeAccess({ audience, target }: { audience: string; target: number }) {
	const team = await generateKeyPair("RS256");
	const jwks = { keys: [{ ...(await exportJWK(team.publicKey)), kid: "fake-team", alg: "RS256", use: "sig" }] };
	let issuer = "";

	const mint = (claims: JWTPayload, options: MintOptions = {}) =>
		new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: "fake-team" })
			.setIssuer(options.issuer ?? issuer)
			.setAudience(options.audience ?? audience)
			.setIssuedAt()
			.setExpirationTime(options.exp ?? Math.floor(Date.now() / 1000) + 3600)
			.sign(options.key ?? team.privateKey);

	/** The request's head as Otto gets it: Access's JWT added, any the client sent replaced. */
	const head = (request: IncomingMessage, jwt: string) => {
		const lines = [`${request.method} ${request.url} HTTP/1.1`];
		for (let i = 0; i < request.rawHeaders.length; i += 2) {
			const name = request.rawHeaders[i] as string;
			if (name.toLowerCase() !== "cf-access-jwt-assertion") lines.push(`${name}: ${request.rawHeaders[i + 1]}`);
		}
		lines.push(`Cf-Access-Jwt-Assertion: ${jwt}`);
		return `${lines.join("\r\n")}\r\n\r\n`;
	};

	/** Whether the request presents a service token (right or wrong): Access answers such a request 401, not 302. */
	const presentsToken = (request: IncomingMessage) =>
		typeof request.headers["cf-access-client-id"] === "string" ||
		typeof request.headers["cf-access-client-secret"] === "string";

	/** Service tokens by client ID: their secret, and whether the owner revoked them. */
	const tokens = new Map<string, { secret: string; revoked: boolean }>();

	/** Who Access lets this request through as, or `undefined` for 401. */
	const caller = (request: IncomingMessage): JWTPayload | undefined => {
		const id = request.headers["cf-access-client-id"];
		const secret = request.headers["cf-access-client-secret"];
		if (typeof id === "string" || typeof secret === "string") {
			const token = typeof id === "string" ? tokens.get(id) : undefined;
			if (!token || token.revoked || token.secret !== secret) return undefined;
			return { common_name: id, type: "app", sub: "" };
		}
		if (fake.login) return fake.login;
		return session(request)?.claims;
	};

	/** Browser logins by the id their `CF_Authorization` cookie holds: who, and until when (seconds since the epoch). */
	const sessions = new Map<string, { claims: JWTPayload; exp: number }>();
	/** The request's login cookie's session, while it lasts. */
	const session = (request: IncomingMessage) => {
		const cookie = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
		const found = cookie === undefined ? undefined : sessions.get(cookie);
		return found && found.exp > Date.now() / 1000 ? found : undefined;
	};
	/** The JWT for this request's caller: a browser login's lasts as long as its cookie. */
	const jwtFor = (request: IncomingMessage, login: JWTPayload) =>
		mint(login, { exp: fake.login || !session(request) ? fake.loginExp : session(request)?.exp });

	/** Where Access sends a request without a login: its login page, on the team's own origin, then back here. */
	const loginUrl = (request: IncomingMessage) => {
		const back = `http://${request.headers.host ?? `127.0.0.1:${fake.port}`}${request.url}`;
		return `http://localhost:${fake.port}/cdn-cgi/access/login?redirect_url=${encodeURIComponent(back)}`;
	};

	/** Access's own pages: the login page (on the team's origin) and the app's `authorized` endpoint. */
	const accessPage = (request: IncomingMessage, response: ServerResponse): boolean => {
		const url = new URL(request.url ?? "/", "http://fake");
		const back = url.searchParams.get("redirect_url") ?? "/";
		if (url.pathname === "/cdn-cgi/access/login") {
			fake.loginPages.push(back);
			if (!fake.loginAs) {
				response.writeHead(403, { "content-type": "text/plain" }).end("fake Access: nobody logs in\n");
				return true;
			}
			const id = randomUUID();
			sessions.set(id, { claims: fake.loginAs, exp: fake.loginExp ?? Math.floor(Date.now() / 1000) + 3600 });
			const target = new URL(back);
			const authorized = `${target.origin}/cdn-cgi/access/authorized?session=${id}&redirect_url=${encodeURIComponent(back)}`;
			response.writeHead(302, { location: authorized }).end();
			return true;
		}
		if (url.pathname === "/cdn-cgi/access/authorized") {
			const id = url.searchParams.get("session") ?? "";
			response
				.writeHead(302, {
					location: back,
					"set-cookie": `CF_Authorization=${id}; Path=/; HttpOnly; SameSite=Lax`,
				})
				.end();
			return true;
		}
		return false;
	};

	const fake = {
		/** Who Access takes the caller for; `null` refuses, as Access does without a login. */
		login: null as JWTPayload | null,
		/**
		 * When the login's JWT expires (seconds since the epoch); an hour from minting if unset. A login made at the login
		 * page lasts until then too, its cookie and every JWT minted for it.
		 */
		loginExp: undefined as number | undefined,
		/** Who logs in at the login page (GitHub or a one-time PIN, played here); `null` logs nobody in (403). */
		loginAs: null as JWTPayload | null,
		/** Each visit to the login page: where it was to send the browser back to. */
		loginPages: [] as string[],
		issuer: "",
		port: 0,
		mint,
		/**
		 * Each upgrade Access saw: the service token it presented, if any, and Access's answer (101 forwarded, 401 for a
		 * wrong token, or 302 to the login page without a login).
		 */
		upgrades: [] as Array<{ clientId: string | undefined; status: 101 | 302 | 401 }>,
		/** A service token Access lets through as its holder, with a new JWT on each connection. */
		serviceToken(clientId: string, secret: string) {
			tokens.set(clientId, { secret, revoked: false });
		},
		/** The owner revokes the token: its next request gets 401. Sockets already open stay open (Access never closes one). */
		revoke(clientId: string) {
			const token = tokens.get(clientId);
			if (token) token.revoked = true;
		},
		/** Drops every WebSocket Access forwards, as a network change would; logins and cookies stay as they are. */
		dropSockets() {
			for (const socket of open) socket.destroy();
			open.clear();
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};

	/** The browser's side of each forwarded WebSocket, while open. */
	const open = new Set<import("node:stream").Duplex>();

	const server = createServer(async (request, response) => {
		if (request.url === "/cdn-cgi/access/certs") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jwks));
			return;
		}
		if (accessPage(request, response)) return;
		const login = caller(request);
		if (!login) {
			if (presentsToken(request)) return void response.writeHead(401).end("fake Access: not logged in\n");
			return void response.writeHead(302, { location: loginUrl(request) }).end();
		}
		const upstream = await fetch(`http://127.0.0.1:${target}${request.url}`, {
			method: request.method,
			headers: { "Cf-Access-Jwt-Assertion": await jwtFor(request, login) },
		});
		// The body as bytes (an icon is no text), already decoded by fetch: its encoding and length headers no longer fit.
		const headers = Object.fromEntries(
			[...upstream.headers].filter(([name]) => name !== "content-encoding" && name !== "content-length"),
		);
		response.writeHead(upstream.status, headers).end(Buffer.from(await upstream.arrayBuffer()));
	});
	server.on("upgrade", async (request, client, rest) => {
		const login = caller(request);
		const clientId = request.headers["cf-access-client-id"];
		const refusal = presentsToken(request) ? 401 : 302;
		fake.upgrades.push({
			clientId: typeof clientId === "string" ? clientId : undefined,
			status: login ? 101 : refusal,
		});
		if (!login && refusal === 401) return void client.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
		if (!login)
			return void client.end(`HTTP/1.1 302 Found\r\nLocation: ${loginUrl(request)}\r\nContent-Length: 0\r\n\r\n`);
		const jwt = await jwtFor(request, login);
		open.add(client);
		client.on("close", () => open.delete(client));
		const upstream = connect(target, "127.0.0.1", () => {
			upstream.write(head(request, jwt));
			if (rest.length) upstream.write(rest);
			upstream.pipe(client).pipe(upstream);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	fake.port = (server.address() as { port: number }).port;
	issuer = fake.issuer = `http://127.0.0.1:${fake.port}`;
	return fake;
}
