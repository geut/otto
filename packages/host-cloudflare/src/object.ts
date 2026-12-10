import { DurableObject } from "cloudflare:workers";
import { createModels, InMemoryCredentialStore, type Models } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { Report, Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { BridgeLink, Otto, parseModelRef } from "@otto/core";
import { encode, type OttoMessage } from "@otto/core/protocol";

/** While the Harness has work, the alarm comes back this often, so work a lost instance left is picked up. */
const HEARTBEAT_MS = 60_000;
const BRIDGE = "bridge";

export type Env = {
	readonly OTTO: DurableObjectNamespace<OttoObject>;
	/** `provider/model-id`; default Sonnet 5.5. */
	readonly OTTO_MODEL?: string;
	/** A secret: the owner's Anthropic key. */
	readonly ANTHROPIC_API_KEY?: string;
};

/**
 * Otto, hosted in a Durable Object. The factory bridge holds a hibernatable WebSocket to it; the runtime answers the
 * bridge's pings, so an idle Otto hibernates with the socket open. Its alarm wakes it when the Harness has work.
 */
export class OttoObject extends DurableObject<Env> {
	#otto!: Otto;
	#link!: BridgeLink;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		void ctx.blockConcurrencyWhile(async () => {
			// A fallback before anything can throw: an object whose open fails is started again by its alarm.
			const fallback = Date.now() + HEARTBEAT_MS;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);

			this.#otto = await Otto.open({
				storage: await openDurableObjectSqliteStorage(ctx.storage),
				models: await this.models(),
				model: parseModelRef(env.OTTO_MODEL),
				wakeHost: (wake) =>
					this.#arm(wake).catch((error: unknown) => {
						// A missing alarm could strand work: reset, and arm again on the next start.
						ctx.abort("Otto's alarm could not be set");
						throw error;
					}),
				onReport: (report) => this.#report(report),
			});
			this.#link = new BridgeLink(this.#otto, (message) => this.#sendToBridge(message));
		});
	}

	/** The models Otto can use. Tests replace them. */
	protected async models(): Promise<Models> {
		const credentials = new InMemoryCredentialStore();
		const key = this.env.ANTHROPIC_API_KEY;
		if (key) await credentials.modify("anthropic", async () => ({ type: "api_key", key }));
		const models = createModels({ credentials });
		models.setProvider(anthropicProvider());
		return models;
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		// One bridge per Otto: a new connection means the old one is stale.
		for (const old of this.ctx.getWebSockets(BRIDGE)) old.close(4000, "replaced by a newer bridge connection");
		this.ctx.acceptWebSocket(server, [BRIDGE]);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(_ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		await this.#link.receive(raw);
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		// Finish the close handshake ourselves: a hibernatable socket doesn't, and the bridge would hang in CLOSING
		// (spikes/parked-tool). 1005 and 1006 can't be sent back, and a socket that's already gone throws.
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
		} catch {}
	}

	override async webSocketError(): Promise<void> {}

	override async alarm(): Promise<void> {
		await this.#otto.resume();
	}

	#sendToBridge(message: OttoMessage): void {
		const text = encode(message);
		for (const ws of this.ctx.getWebSockets(BRIDGE)) {
			try {
				ws.send(text);
			} catch {
				// Closing already: the bridge sends its says again when it reconnects.
			}
		}
	}

	#report(report: Report): void {
		console.error(`otto: ${report.kind}`, report.error);
		// The Harness closed itself. Starting the object again reopens it; the bridge reconnects and sends its says again.
		if (report.kind === "storage_failed") this.ctx.abort("Otto's storage failed");
	}

	async #arm(wake: Wake): Promise<void> {
		const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
		const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
		if (at === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}
}
