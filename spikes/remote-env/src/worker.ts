// PROTOTYPE, throwaway. Spike: pi-env's RemoteExecutionEnv inside a Durable Object, its daemon on the laptop, the
// bytes carried over the factory bridge's WebSocket. See ../README.md.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, type Wake } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { Connection, RemoteExecutionEnv, type TransportEvents } from "@earendil-works/pi-env";

const context = BACKGROUND_CONTEXT;
const HEARTBEAT_MS = 60_000;
/** The env connection closes this long after the Harness has nothing to run. */
const IDLE_CLOSE_MS = 2_000;
const TOKEN_BYTES = 32; // a session token is 32 hex characters at the head of every binary message

type Env = { OTTO: DurableObjectNamespace<Otto> };

/** Scripted model: the input is one tool call as JSON ({"tool": "bash", "args": {...}}); a tool result becomes the answer. */
const fauxStep = (transcript: { messages: Array<{ role: string; content: unknown; isError?: boolean }> }) => {
	const last = transcript.messages.at(-1);
	if (last?.role === "toolResult") {
		const text = (last.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("");
		return fauxAssistantMessage(`${last.isError ? "TOOL ERROR" : "tool result"}:\n${text}`);
	}
	const call = JSON.parse(String(last?.content)) as { tool: string; args: Record<string, unknown> };
	return fauxAssistantMessage(fauxToolCall(call.tool, call.args), { stopReason: "toolUse" });
};

export class Otto extends DurableObject<Env> {
	readonly #instance = crypto.randomUUID().slice(0, 8);
	#harness!: Harness;
	#db!: DurableObjectSqliteDatabase;
	/** The pi-env connection: created on the first tool call, closed when the Harness goes idle. */
	#connection: Connection | undefined;
	/** Open daemon sessions by token: where the bridge's bytes for each go. */
	readonly #sessions = new Map<string, TransportEvents>();
	#closeTimer: ReturnType<typeof setTimeout> | undefined;
	/** When daemon bytes arrived (ms) and how many, newest last: to see whether output reaches the object as it runs. */
	readonly #arrivals: Array<[number, number]> = [];

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		void ctx.blockConcurrencyWhile(async () => {
			const fallback = Date.now() + HEARTBEAT_MS;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
			this.#db = new DurableObjectSqliteDatabase(ctx.storage);
			await this.#db.exec(
				"CREATE TABLE IF NOT EXISTS spike_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, text TEXT NOT NULL)",
			);
			await this.#log(`object started: instance ${this.#instance}`);

			const faux = fauxProvider();
			faux.setResponses(Array.from({ length: 200 }, () => fauxStep as never));
			const models = createModels();
			models.setProvider(faux.provider);
			const registry = createRegistry();
			registry.install(createCodingTools());
			this.#harness = await Harness.open(
				await SqliteStorage.open(this.#db),
				{
					models,
					registry,
					env: () => this.#remoteEnv(),
					onWake: (wake) => {
						void this.#arm(wake).catch(() => ctx.abort("Alarm write failed"));
						this.#onWake(wake);
					},
				},
				context,
			);
			await this.#arm(this.#harness.wake());
			this.#harness.resume();
		});
	}

	// ─── The environment ────────────────────────────────────────────────────────

	#remoteEnv(): RemoteExecutionEnv {
		const cwd = this.ctx.storage.kv.get<string>("bridge.cwd");
		if (cwd === undefined) throw new Error("no factory bridge has said where its project is");
		this.#connection ??= new Connection({
			transport: async (token, events) => this.#openTransport(token, events),
			onLog: (text) => void this.#log(`daemon stderr: ${text.trim().slice(0, 200)}`),
		});
		return new RemoteExecutionEnv({ connection: this.#connection, id: "otto:laptop", cwd });
	}

	/** pi-env's transport: one daemon session, its bytes multiplexed on the bridge's socket under its token. */
	async #openTransport(token: string, events: TransportEvents) {
		const ws = this.ctx.getWebSockets("bridge")[0];
		if (ws === undefined) throw new Error("no factory bridge connected");
		this.#sessions.set(token, events);
		ws.send(JSON.stringify({ type: "env-open", token }));
		await this.#log(`env session ${token.slice(0, 8)} opened over the bridge`);
		const head = new TextEncoder().encode(token);
		return {
			write: (bytes: Uint8Array) => {
				const message = new Uint8Array(TOKEN_BYTES + bytes.byteLength);
				message.set(head, 0);
				message.set(bytes, TOKEN_BYTES);
				try {
					ws.send(message);
				} catch {}
			},
			close: () => {
				this.#sessions.delete(token);
				try {
					ws.send(JSON.stringify({ type: "env-close", token }));
				} catch {}
				void this.#log(`env session ${token.slice(0, 8)} closed by the object`);
			},
		};
	}

	#onWake(wake: Wake): void {
		clearTimeout(this.#closeTimer);
		if (wake.active || this.#connection === undefined) return;
		if (this.ctx.storage.kv.get<boolean>("keepEnvOpen") === true) return;
		this.#closeTimer = setTimeout(() => this.#closeEnv("the Harness went idle"), IDLE_CLOSE_MS);
	}

	#closeEnv(why: string): void {
		if (this.#connection === undefined) return;
		this.#connection.close();
		this.#connection = undefined;
		void this.#log(`env connection closed: ${why}`);
	}

	// ─── The bridge's socket ────────────────────────────────────────────────────

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket", { status: 426 });
		const [client, server] = Object.values(new WebSocketPair());
		for (const old of this.ctx.getWebSockets("bridge")) old.close(4000, "replaced by a newer bridge connection");
		this.ctx.acceptWebSocket(server, ["bridge"]);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string") {
			const bytes = new Uint8Array(message);
			const token = new TextDecoder().decode(bytes.subarray(0, TOKEN_BYTES));
			const events = this.#sessions.get(token);
			this.#arrivals.push([Date.now(), bytes.byteLength - TOKEN_BYTES]);
			if (this.#arrivals.length > 12) this.#arrivals.shift();
			if (events !== undefined) return events.data(bytes.subarray(TOKEN_BYTES));
			// A session this instance never opened (it was evicted or hibernated since): end it on the laptop.
			ws.send(JSON.stringify({ type: "env-close", token }));
			return this.#log(`bytes for unknown env session ${token.slice(0, 8)}: told the bridge to end it`);
		}
		const value = JSON.parse(message);
		if (value.type === "hello") {
			this.ctx.storage.kv.put("bridge.cwd", value.cwd);
			return this.#log(`bridge said hello (project ${value.cwd})`);
		}
		if (value.type === "env-log") return this.#sessions.get(value.token)?.log(value.text);
		if (value.type === "env-end") {
			const events = this.#sessions.get(value.token);
			this.#sessions.delete(value.token);
			events?.end(`the bridge ended the daemon: ${value.reason}`);
			return this.#log(`env session ${String(value.token).slice(0, 8)} ended on the laptop: ${value.reason}`);
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
		} catch {}
		for (const [token, events] of this.#sessions) events.end(`the bridge disconnected (${code} ${reason})`.trim());
		this.#sessions.clear();
		await this.#log(`bridge disconnected (${code})`);
	}

	override async alarm(): Promise<void> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		this.#harness.resume();
	}

	// ─── RPC for the Worker's HTTP routes ───────────────────────────────────────

	async ask(text: string): Promise<string> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		const submission = await (await this.#root()).submit({ type: "input", content: text, requestId: crypto.randomUUID() }, context);
		await this.#log(`owner asked: ${text.slice(0, 120)}`);
		return submission.id;
	}

	async answer(submissionId: string, timeoutMs: number): Promise<unknown> {
		const submission = await this.#harness.submission(submissionId as never, context);
		if (submission === undefined) return { status: "not_found" };
		// The timer is cleared: a pending timer keeps the object from hibernating (scenario C caught this).
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve({ status: "still_waiting" }), timeoutMs)));
		const settled = (await Promise.race([submission.wait(context), timeout])) as Record<string, unknown>;
		clearTimeout(timer);
		if (settled.status !== "done") return settled;
		const page = await (await this.#root()).entries({}, 20, undefined, context);
		const entry = page.items.find((item) => (item as { id?: unknown }).id === settled.answer) as
			| { model?: Array<{ content: Array<{ type: string; text?: string }> }> }
			| undefined;
		return { status: "done", answer: (entry?.model?.[0]?.content ?? []).map((part) => part.text ?? "").join("") };
	}

	/** Spike switch: drop the bridge's socket from this side, as a network drop would, with the bridge still running. */
	async dropBridge(): Promise<void> {
		for (const ws of this.ctx.getWebSockets("bridge")) ws.close(4002, "spike: link dropped");
		for (const events of this.#sessions.values()) events.end("the bridge's link dropped");
		this.#sessions.clear();
		await this.#log("spike: dropped the bridge's socket");
	}

	async keepEnvOpen(keep: boolean): Promise<void> {
		this.ctx.storage.kv.put("keepEnvOpen", keep);
		if (!keep) this.#closeEnv("keep-open switched off");
	}

	async state(): Promise<unknown> {
		const root = await this.#root();
		// The live view, read through a watch's first value (harness.snapshot(LiveDoc) shows the same).
		const watch = await root.watch(context);
		const live = (watch.value as { docs?: Record<string, unknown> }).docs?.["pi.live"] as
			| { tools?: Array<Record<string, unknown>> }
			| undefined;
		await watch.stop();
		const log = await this.#db.all<{ at: number; text: string }>(
			"SELECT at, text FROM (SELECT * FROM spike_log ORDER BY seq DESC LIMIT 10) ORDER BY seq",
		);
		return {
			instance: this.#instance,
			bridgeSockets: this.ctx.getWebSockets("bridge").length,
			envConnection: this.#connection === undefined ? "none" : "open",
			envSessions: [...this.#sessions.keys()].map((token) => token.slice(0, 8)),
			daemonBytesIn: this.#arrivals.map(([at, size]) => `${new Date(at).toISOString().slice(17, 23)}:${size}`),
			harnessWake: this.#harness.wake(),
			toolSlots: (live?.tools ?? []).map((slot) => ({
				name: slot.name,
				status: slot.status,
				output: typeof slot.output === "string" ? slot.output.slice(-200) : JSON.stringify(slot.output ?? null).slice(-200),
			})),
			log: log.map((line) => `${new Date(line.at).toISOString().slice(11, 23)} ${line.text}`),
		};
	}

	// ─── Helpers ────────────────────────────────────────────────────────────────

	async #root() {
		return this.#harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	}

	async #arm(wake: Wake): Promise<void> {
		const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
		const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
		if (at === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}

	async #log(text: string): Promise<void> {
		await this.#db.run("INSERT INTO spike_log (at, text) VALUES (?, ?)", Date.now(), text);
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const otto = env.OTTO.get(env.OTTO.idFromName("owner"));
		if (url.pathname === "/bridge") return otto.fetch(request);
		if (url.pathname === "/ask" && request.method === "POST") return Response.json({ submissionId: await otto.ask(await request.text()) });
		if (url.pathname === "/answer") {
			return Response.json(await otto.answer(url.searchParams.get("id") ?? "", Number(url.searchParams.get("timeoutMs") ?? 20_000)));
		}
		if (url.pathname === "/drop-bridge") return Response.json(await otto.dropBridge());
		if (url.pathname === "/keep-env-open") return Response.json(await otto.keepEnvOpen(url.searchParams.get("on") === "1"));
		if (url.pathname === "/state") return Response.json(await otto.state());
		return new Response("Otto remote-env spike: POST /ask (a tool call as JSON), GET /answer?id=, GET /state, WS /bridge\n");
	},
};
