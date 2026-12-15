// A stand-in for Cloudflare Access in front of `wrangler dev`: it serves the team's key set at
// `/cdn-cgi/access/certs`, mints JWTs signed with its own key, and forwards requests (WebSocket upgrades included)
// to Otto with a JWT for the caller: a service token's holder when the request presents one Access knows and hasn't
// revoked (a wrong or revoked one gets 401, as under strict mode), otherwise whoever `login` says is logged in.
import { createServer, type IncomingMessage } from "node:http";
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
		return fake.login ?? undefined;
	};

	const fake = {
		/** Who Access takes the caller for; `null` refuses, as Access does without a login. */
		login: null as JWTPayload | null,
		/** When the login's JWT expires (seconds since the epoch); an hour from minting if unset. */
		loginExp: undefined as number | undefined,
		issuer: "",
		port: 0,
		mint,
		/** Each upgrade Access saw: the service token it presented, if any, and Access's answer (101 forwarded, or 401). */
		upgrades: [] as Array<{ clientId: string | undefined; status: 101 | 401 }>,
		/** A service token Access lets through as its holder, with a new JWT on each connection. */
		serviceToken(clientId: string, secret: string) {
			tokens.set(clientId, { secret, revoked: false });
		},
		/** The owner revokes the token: its next request gets 401. Sockets already open stay open (Access never closes one). */
		revoke(clientId: string) {
			const token = tokens.get(clientId);
			if (token) token.revoked = true;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};

	const server = createServer(async (request, response) => {
		if (request.url === "/cdn-cgi/access/certs") {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jwks));
			return;
		}
		const login = caller(request);
		if (!login) return void response.writeHead(401).end("fake Access: not logged in\n");
		const upstream = await fetch(`http://127.0.0.1:${target}${request.url}`, {
			method: request.method,
			headers: { "Cf-Access-Jwt-Assertion": await mint(login, { exp: fake.loginExp }) },
		});
		response.writeHead(upstream.status, Object.fromEntries(upstream.headers)).end(await upstream.text());
	});
	server.on("upgrade", async (request, client, rest) => {
		const login = caller(request);
		const clientId = request.headers["cf-access-client-id"];
		fake.upgrades.push({ clientId: typeof clientId === "string" ? clientId : undefined, status: login ? 101 : 401 });
		if (!login) return void client.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
		const jwt = await mint(login, { exp: fake.loginExp });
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
