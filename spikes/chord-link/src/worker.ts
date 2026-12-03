// PROTOTYPE, throwaway. Otto's Durable Object for the spike: pi-durable's Harness on DO SQLite (as pi's
// packages/durable/test-workers/worker.ts does) and a Chord host at the address `otto` serving `Conversation`, a
// Chord object over the Harness's root Conversation view (as pi's packages/durable/test/examples/36-durable-views.ts).
//
// Routes (the worker forwards /do/* to the one object "owner"):
//   GET  /do/state                      what the object holds now: instance, links, events, the Conversation
//   GET  /do/link?role=&name=&mode=     a WebSocket; mode `std`: Chord's webSocketLink on an accepted socket (as shipped);
//                                       `hib`: the hibernation API with HibernatingLink; `raw`: hibernation, no Chord
//   POST /do/heartbeat?ping=ms          closes the host and makes a new one with that heartbeat (for the idle test)

import { DurableObject } from "cloudflare:workers";
import { constant, createHost, defineFacet, type Host, sleep, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Conversation, Otto, type P } from "./contracts.ts";
import { HibernatingLink } from "./hibernating-link.ts";

const context = BACKGROUND_CONTEXT;
const AGENT = { agent: { model: { provider: "faux", modelId: "faux-1" } } };

type Env = { OTTO: DurableObjectNamespace };

type LinkInfo = { name: string; role: string; mode: string; opened: string; closed?: string };

/** An entry's text, whatever its kind. */
function textOf(data: unknown): string {
	if (typeof data === "string") return data;
	if (data !== null && typeof data === "object") {
		const d = data as { content?: unknown; text?: unknown; message?: unknown };
		if (typeof d.content === "string") return d.content;
		if (Array.isArray(d.content)) {
			return d.content
				.map((part: { text?: string; type?: string }) => part?.text ?? `[${part?.type}]`)
				.join(" ");
		}
		if (typeof d.text === "string") return d.text;
		if (d.message !== undefined) return textOf(d.message);
	}
	return JSON.stringify(data ?? null).slice(0, 80);
}

/** The newest user text in a model request, for the faux model's echo. */
function lastUserText(request: { messages?: readonly { role: string; content: unknown }[] }): string {
	const user = [...(request.messages ?? [])].reverse().find((m) => m.role === "user");
	return user === undefined ? "(nothing)" : textOf(user);
}

export class OttoObject extends DurableObject<Env> {
	/** This instance: a new one after every eviction. */
	readonly instance = crypto.randomUUID().slice(0, 8);
	readonly #state: DurableObjectState;
	#harness!: Harness;
	#host!: Host<P>;
	#ping = 15_000;
	readonly #links = new Map<WebSocket, HibernatingLink>();
	readonly #linkInfo: LinkInfo[] = [];
	readonly #events: string[] = [];

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#state = ctx;
		void ctx.blockConcurrencyWhile(async () => {
			const constructions = (ctx.storage.kv.get<number>("constructions") ?? 0) + 1;
			ctx.storage.kv.put("constructions", constructions);
			this.#log(`constructed instance ${this.instance} (construction #${constructions})`);
			const faux = fauxProvider();
			faux.setResponses(
				Array.from({ length: 200 }, () => (request: never) => fauxAssistantMessage(`Otto heard: ${lastUserText(request)}`)),
			);
			const models = createModels();
			models.setProvider(faux.provider);
			this.#harness = await Harness.open(
				await openDurableObjectSqliteStorage(ctx.storage),
				{
					models,
					registry: createRegistry(),
					onWake: (wake) => void this.#arm(wake).catch(() => ctx.abort("alarm write failed")),
				},
				context,
			);
			await this.#harness.root(context, AGENT);
			await this.#arm(this.#harness.wake());
			this.#harness.resume();
			this.#host = await this.#makeHost();
		});
	}

	#log(line: string): void {
		const stamped = `${new Date().toISOString().slice(11, 23)} [${this.instance}] ${line}`;
		console.log(`OTTO ${stamped}`);
		this.#events.push(stamped);
		if (this.#events.length > 40) this.#events.shift();
	}

	async #arm(wake: Wake): Promise<void> {
		if (wake.at === undefined && !wake.active) await this.#state.storage.deleteAlarm();
		else await this.#state.storage.setAlarm(wake.at ?? Date.now() + 60_000);
	}

	async alarm(): Promise<void> {
		this.#log("alarm");
		await this.#arm({ ...this.#harness.wake(), active: true });
		this.#harness.resume();
	}

	async #makeHost(): Promise<Host<P>> {
		const harness = this.#harness;
		const log = (line: string) => this.#log(line);
		const instance = this.instance;
		const facet = defineFacet<P>((host) => {
			host.serve(Conversation, (_params, principal, self) => {
				log(`Conversation object activated for ${JSON.stringify(principal)}`);
				// pi-durable's view as a Chord source: one frame per Harness commit.
				const view = self.follow((observer, ctx) =>
					harness.observeConversation(ROOT_CONVERSATION_ID, observer as never, ctx, { min: 12 }),
				);
				return {
					servedBy: constant(instance),
					entries: self.derive([view], ([v]) =>
						v.entries.map((entry) => ({ id: String(entry.id), kind: entry.kind, text: textOf(entry.data ?? entry.model?.[0]) })),
					),
					running: self.derive([view], ([v]) => {
						const live = v.docs["pi.live"] as { run?: unknown } | undefined;
						return live?.run !== undefined && live?.run !== null;
					}),
					say: async ({ text }, ctx) => {
						await this.#arm({ ...harness.wake(), active: true });
						const root = await harness.root(ctx, AGENT);
						const submission = await root.submit({ type: "input", content: text }, ctx);
						log(`say(${JSON.stringify(text)}) from ${JSON.stringify(ctx.principal)} -> ${submission.id}`);
						return String(submission.id);
					},
					slow: async ({ ms, label }, ctx) => {
						log(`slow(${label}) started for ${JSON.stringify(ctx.principal)}`);
						try {
							await sleep(ms, ctx);
						} catch (error) {
							log(`slow(${label}) handler aborted: ${(error as Error).message}`);
							throw error;
						}
						log(`slow(${label}) finished`);
						return `slow(${label}) done after ${ms} ms`;
					},
				};
			});
		});
		const host = createHost<P>({
			address: Otto(),
			principal: { kind: "otto" },
			heartbeat: { ping: this.#ping, close: this.#ping * 2 },
			onError: (error) => log(`host onError: ${JSON.stringify(error, (_k, v) => (v instanceof Error ? v.message : v))}`),
		});
		await host.load([{ name: "otto.core", facet }], context);
		log(`chord host loaded (heartbeat ping ${this.#ping} ms)`);
		return host;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/state")) return Response.json(await this.#snapshot());
		if (url.pathname.endsWith("/heartbeat")) {
			this.#ping = Number(url.searchParams.get("ping") ?? 15_000);
			await this.#host.close(context);
			this.#host = await this.#makeHost();
			return Response.json({ instance: this.instance, ping: this.#ping });
		}
		if (url.pathname.endsWith("/link")) return this.#link(request, url);
		return new Response("not found", { status: 404 });
	}

	#link(request: Request, url: URL): Response {
		if (request.headers.get("upgrade") !== "websocket") return new Response("expected a WebSocket", { status: 426 });
		const role = url.searchParams.get("role") ?? "phone";
		const name = url.searchParams.get("name") ?? role;
		const mode = url.searchParams.get("mode") ?? "hib";
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		const info: LinkInfo = { name, role, mode, opened: new Date().toISOString().slice(11, 23) };
		this.#linkInfo.push(info);
		const factory = url.searchParams.get("factory") ?? name;
		const principal: P = role === "owner" || role === "phone" ? { kind: "owner", via: name } : { kind: "bridge", factory };
		if (role === "parent") {
			// Step 7's other wiring: the bridge is this host's *parent* (it routes `otto` holds here and relays its
			// clients' holds with origins, which Chord honours only on parent and route links). One parent at a time.
			this.#state.acceptWebSocket(server, ["chord", name]);
			const link = new HibernatingLink(server);
			this.#links.set(server, link);
			try {
				this.#host.connect(link, { principal }, context);
				this.#log(`hib link ${name} connected as this host's PARENT (${JSON.stringify(principal)})`);
			} catch (error) {
				this.#log(`host.connect refused ${name}: ${(error as Error).message}`);
				link.close();
			}
		} else if (mode === "raw") {
			this.#state.acceptWebSocket(server, ["raw", name]);
			this.#log(`raw hibernatable socket ${name} accepted (no Chord)`);
		} else if (mode === "std") {
			// As shipped: Chord's webSocketLink on a socket this object accepted with the standard API.
			server.accept();
			const link = webSocketLink(server as never);
			this.#host.accept(link, { principal }, context);
			server.addEventListener("close", () => {
				info.closed = new Date().toISOString().slice(11, 23);
				this.#log(`std link ${name} closed`);
			});
			this.#log(`std link ${name} accepted as ${JSON.stringify(principal)} (webSocketLink, server.accept())`);
		} else {
			this.#state.acceptWebSocket(server, ["chord", name]);
			const link = new HibernatingLink(server);
			this.#links.set(server, link);
			this.#host.accept(link, { principal }, context);
			this.#log(`hib link ${name} accepted as ${JSON.stringify(principal)} (ctx.acceptWebSocket + HibernatingLink)`);
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): Promise<void> {
		const [kind, name] = this.#state.getTags(socket);
		if (kind === "raw") {
			this.#log(`raw ${name} got ${JSON.stringify(message)}`);
			socket.send(`instance ${this.instance} got ${message}`);
			return;
		}
		const link = this.#links.get(socket);
		if (link === undefined) {
			// The socket outlived the instance that ran its Chord link (eviction after hibernation): Chord's link
			// state (handshake, holds, calls) was in memory and is gone. The peer must reconnect and re-hold.
			this.#log(`chord frame on ${name}, but this instance has no link for it: closing 4001`);
			socket.close(4001, "chord link state lost; reconnect");
			return;
		}
		link.deliver(message);
	}

	async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
		const [kind, name] = this.#state.getTags(socket);
		this.#log(`${kind} socket ${name} closed (${code} ${reason})`);
		const info = this.#linkInfo.findLast((each) => each.name === name && each.closed === undefined);
		if (info !== undefined) info.closed = new Date().toISOString().slice(11, 23);
		this.#links.get(socket)?.ended();
		this.#links.delete(socket);
		try {
			socket.close(code, reason);
		} catch {}
	}

	async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
		this.#log(`socket error: ${String(error)}`);
		this.#links.get(socket)?.ended();
		this.#links.delete(socket);
	}

	async #snapshot() {
		const observed = await this.#harness.observeConversation(
			ROOT_CONVERSATION_ID,
			{ advance: () => {}, end: () => {} },
			context,
			{ min: 12 },
		);
		const entries = observed.value.entries.map((entry) => `${entry.kind}: ${textOf(entry.data ?? entry.model?.[0])}`);
		observed.detach();
		return {
			instance: this.instance,
			constructions: this.#state.storage.kv.get<number>("constructions"),
			hibernatableSockets: this.#state.getWebSockets().map((socket) => this.#state.getTags(socket).join(":")),
			links: this.#linkInfo,
			activity: this.#host.activity.value,
			conversation: entries,
			events: this.#events,
		};
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith("/do/")) return new Response("otto chord-link spike: see /do/state");
		return env.OTTO.get(env.OTTO.idFromName("owner")).fetch(request);
	},
};
