// PROTOTYPE, throwaway. Spike: does a WebSocket reach a Durable Object through Cloudflare Access, for the bridge
// (service token) and for the owner (browser login)? And does the object hibernate while the socket stays open?
// See ../README.md.
import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, jwtVerify } from "jose";

type Env = { PROBE: DurableObjectNamespace<Probe>; ACCESS_AUD?: string; ACCESS_TEAM_DOMAIN?: string };
type Identity = Record<string, unknown>;

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

/** Who is calling, from the JWT Access puts on every request it lets through. Without Access configured (local dev) nobody is checked. */
async function identify(request: Request, env: Env): Promise<{ identity: Identity } | { refused: string }> {
	const sawServiceTokenHeaders = request.headers.has("CF-Access-Client-Id");
	if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return { identity: { kind: "unchecked (local, no Access)", sawServiceTokenHeaders } };
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (token === null) return { refused: "no Cf-Access-Jwt-Assertion header: this request did not come through Access" };
	jwks ??= createRemoteJWKSet(new URL(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`));
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer: `https://${env.ACCESS_TEAM_DOMAIN}`, audience: env.ACCESS_AUD });
		const expiresInS = typeof payload.exp === "number" ? payload.exp - Math.floor(Date.now() / 1000) : null;
		return {
			identity:
				typeof payload.email === "string"
					? { kind: "person", email: payload.email, type: payload.type, expiresInS }
					: { kind: "service token", commonName: payload.common_name, type: payload.type, expiresInS },
		};
	} catch (error) {
		return { refused: `the Access JWT did not verify: ${(error as Error).message}` };
	}
}

export class Probe extends DurableObject<Env> {
	// In memory only: a new value means the object was evicted or hibernated and started again.
	readonly #instance = crypto.randomUUID().slice(0, 8);
	readonly #startedAt = Date.now();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Pings never wake the object: the runtime answers them, also while it hibernates.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	override async fetch(request: Request): Promise<Response> {
		const identity = JSON.parse(request.headers.get("X-Spike-Identity") ?? "{}");
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ identity, connectedAt: Date.now() });
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const text = typeof message === "string" ? message : new TextDecoder().decode(message);
		if (text !== "whoami") return ws.send(JSON.stringify({ echo: text }));
		const { identity, connectedAt } = ws.deserializeAttachment() as { identity: Identity; connectedAt: number };
		ws.send(
			JSON.stringify({
				identity,
				instance: this.#instance,
				instanceAgeS: Math.round((Date.now() - this.#startedAt) / 1000),
				socketAgeS: Math.round((Date.now() - connectedAt) / 1000),
				openSockets: this.ctx.getWebSockets().length,
			}),
		);
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		// Finish the close handshake (the parked-tool spike hung without it).
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
		} catch {}
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
		const who = await identify(request, env);
		if ("refused" in who) return Response.json({ refused: who.refused }, { status: 401 });
		if (url.pathname === "/whoami") return Response.json(who.identity);
		if (url.pathname === "/ws") {
			if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket upgrade", { status: 426 });
			const headers = new Headers(request.headers);
			headers.set("X-Spike-Identity", JSON.stringify(who.identity));
			return env.PROBE.get(env.PROBE.idFromName("owner")).fetch(new Request(request, { headers }));
		}
		return new Response("not found", { status: 404 });
	},
};

/** The owner's side: if this page loads at all, Access has already logged you in. */
const PAGE = `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Otto Access spike</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:16px;max-width:720px}pre{background:#f4f4f4;padding:8px;white-space:pre-wrap;word-break:break-word}button{font-size:15px;margin-right:8px}</style>
<h1>Otto Access spike</h1>
<p>This page loaded, so Access let you in. The buttons open a WebSocket to the Durable Object with your Access cookie.</p>
<button id="connect">Connect</button><button id="whoami">whoami</button><button id="close">Close</button>
<pre id="log"></pre>
<script>
const log = (text) => { document.getElementById("log").textContent += new Date().toLocaleTimeString() + "  " + text + "\\n"; };
let ws;
document.getElementById("connect").onclick = () => {
	ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
	ws.onopen = () => { log("open"); ws.send("whoami"); };
	ws.onmessage = (event) => log("message " + event.data);
	ws.onclose = (event) => log("closed " + event.code + " " + event.reason);
	ws.onerror = () => log("error (the browser hides why; a refused upgrade shows up as this)");
};
document.getElementById("whoami").onclick = () => ws && ws.send("whoami");
document.getElementById("close").onclick = () => ws && ws.close(1000, "owner closed");
fetch("/whoami").then((r) => r.json()).then((j) => log("GET /whoami " + JSON.stringify(j)));
</script>`;
