// PROTOTYPE, throwaway. Spike: a pi-durable tool inside a Durable Object parks until the factory bridge,
// connected over a WebSocket, sends back the result. See ../README.md.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	LiveDoc,
	type Wake,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";

const context = BACKGROUND_CONTEXT;
const HEARTBEAT_MS = 60_000;

type Env = { OTTO: DurableObjectNamespace<Otto>; DEADLINE_MS?: string };

/** What the bridge sends back for one request. */
const BridgeResult = defineSignal({
	name: "otto.bridge-result",
	version: 1,
	schema: obj({ exitCode: num(), output: str() }),
});

/**
 * Scripted model: a new input becomes a laptop_bash call with the input as the command (a leading "[deadline 60s]"
 * sets the call's deadline); a tool result becomes the answer.
 */
const fauxStep = (transcript: { messages: Array<{ role: string; content: unknown }> }) => {
	const last = transcript.messages.at(-1);
	if (last?.role === "toolResult") {
		const text = (last.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("");
		return fauxAssistantMessage(`The laptop answered:\n${text}`);
	}
	const input = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
	const deadline = input.match(/^\[deadline (\d+)s\]\s*/);
	const args = deadline ? { command: input.slice(deadline[0].length), deadline_seconds: Number(deadline[1]) } : { command: input };
	return fauxAssistantMessage(fauxToolCall("laptop_bash", args), { stopReason: "toolUse" });
};

export class Otto extends DurableObject<Env> {
	#harness!: Harness;
	#db!: DurableObjectSqliteDatabase;
	#deadlineMs: number;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#deadlineMs = Number(env.DEADLINE_MS ?? 15_000);
		// Pings never wake the object: the runtime answers them while it hibernates.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		void ctx.blockConcurrencyWhile(async () => {
			const fallback = Date.now() + HEARTBEAT_MS;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);

			// One adapter for Pi and the host's own tables, so both share Pi's operation queue.
			this.#db = new DurableObjectSqliteDatabase(ctx.storage);
			await this.#db.exec(
				`CREATE TABLE IF NOT EXISTS bridge_requests (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, command TEXT NOT NULL, created_at INTEGER NOT NULL, sends INTEGER NOT NULL DEFAULT 0);
				 CREATE TABLE IF NOT EXISTS spike_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, text TEXT NOT NULL);`,
			);
			await this.#log("object started (constructor ran)");

			const faux = fauxProvider();
			faux.setResponses(Array.from({ length: 200 }, () => fauxStep as never));
			const models = createModels();
			models.setProvider(faux.provider);
			const registry = createRegistry();
			registry.install(defineExtension({ name: "factory-bridge", tools: [this.#laptopBash()] }));

			this.#harness = await Harness.open(
				await SqliteStorage.open(this.#db),
				{
					models,
					registry,
					onWake: (wake) => void this.#arm(wake).catch(() => ctx.abort("Alarm write failed")),
				},
				context,
			);
			await this.#arm(this.#harness.wake());
			this.#harness.resume();
		});
	}

	/** The parked tool: one keyed request to the bridge, then asleep until its result or its deadline. */
	#laptopBash() {
		return defineTool({
			name: "laptop_bash",
			description: "Run a shell command on the owner's laptop, through the factory bridge",
			parameters: obj({ command: str(), deadline_seconds: opt(num()) }),
			// A rerun before the park memoizes the same request ID, and the bridge runs each request ID once.
			replay: "safe",
			execute: async ({ command, deadline_seconds }, api, ctx) => {
				const deadlineMs = deadline_seconds === undefined ? this.#deadlineMs : deadline_seconds * 1000;
				const state = await api.readSignal(BridgeResult, "result", ctx);
				if (state?.kind === "value") {
					const { exitCode, output } = state.value;
					await this.#log(`laptop_bash woke with the result (exit ${exitCode})`);
					return { output: [{ type: "text", text: `exit ${exitCode}\n${output}` }], isError: exitCode !== 0 };
				}
				if (state !== undefined) {
					const requestId = (api.checkpoint as { requestId: string } | undefined)?.requestId;
					if (requestId !== undefined) await this.#forget(requestId, "deadline passed");
					return {
						output: [
							{
								type: "text",
								text: "The factory bridge did not answer before the deadline. The command may or may not have run on the laptop.",
							},
						],
						isError: true,
					};
				}
				const requestId = await api.memo("bridge.request", crypto.randomUUID(), ctx);
				await this.#db.run(
					"INSERT OR IGNORE INTO bridge_requests (request_id, task_id, command, created_at) VALUES (?, ?, ?, ?)",
					requestId,
					api.taskId,
					command,
					Date.now(),
				);
				await this.#send(requestId, command);
				await this.#log(`laptop_bash parks on ${requestId.slice(0, 8)} (deadline ${deadlineMs} ms)`);
				return {
					kind: "sleep",
					signals: [BridgeResult.key("result")],
					until: api.now() + deadlineMs,
					checkpoint: { requestId },
				};
			},
			cancel: async (_args, api) => {
				const requestId = (api.checkpoint as { requestId: string } | undefined)?.requestId;
				if (requestId !== undefined) await this.#forget(requestId, "cancelled");
			},
		});
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket", { status: 426 });
		const [client, server] = Object.values(new WebSocketPair());
		for (const old of this.ctx.getWebSockets("bridge")) old.close(4000, "replaced by a newer bridge connection");
		this.ctx.acceptWebSocket(server, ["bridge"]);
		await this.#log("bridge connected");
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		const message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
		if (message.type === "hello") {
			// The bridge (re)connected: everything still pending goes out again; the bridge drops duplicates.
			const pending = await this.#db.all<{ request_id: string; command: string }>(
				"SELECT request_id, command FROM bridge_requests ORDER BY created_at",
			);
			await this.#log(`bridge said hello; resending ${pending.length} pending request(s)`);
			for (const row of pending) await this.#send(row.request_id, row.command);
			return;
		}
		if (message.type === "result") {
			const row = await this.#db.get<{ task_id: string }>(
				"SELECT task_id FROM bridge_requests WHERE request_id = ?",
				message.requestId,
			);
			if (row === undefined) {
				await this.#log(`result for ${String(message.requestId).slice(0, 8)}: no pending request, acked as already handled`);
				ws.send(JSON.stringify({ type: "ack", requestId: message.requestId, outcome: "unknown_request" }));
				return;
			}
			// A signal can start work: arm first, as for any call that can.
			await this.#arm({ ...this.#harness.wake(), active: true });
			const outcome = await this.#harness.signal(
				row.task_id as never,
				BridgeResult,
				"result",
				{ exitCode: message.exitCode, output: message.output },
				context,
			);
			if (outcome !== "invalid") await this.#db.run("DELETE FROM bridge_requests WHERE request_id = ?", message.requestId);
			await this.#log(`result for ${String(message.requestId).slice(0, 8)}: signal ${outcome}`);
			ws.send(JSON.stringify({ type: "ack", requestId: message.requestId, outcome }));
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		// Finish the close handshake: without this the bridge's close() never completes and it never reconnects
		// (found in scenario C). 1005/1006 cannot be sent back, and a socket already gone throws.
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
		} catch {}
		await this.#log(`bridge disconnected (${code} ${reason})`);
	}

	override async alarm(): Promise<void> {
		await this.#log("alarm fired");
		await this.#arm({ ...this.#harness.wake(), active: true });
		this.#harness.resume();
	}

	// ─── RPC for the Worker's HTTP routes ───────────────────────────────────────

	async ask(text: string, requestId: string): Promise<string> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		const root = await this.#root();
		const submission = await root.submit({ type: "input", content: text, requestId }, context);
		await this.#log(`owner asked: ${JSON.stringify(text)}`);
		return submission.id;
	}

	async answer(submissionId: string, timeoutMs: number): Promise<unknown> {
		const submission = await this.#harness.submission(submissionId as never, context);
		if (submission === undefined) return { status: "not_found" };
		const timeout = new Promise((resolve) => setTimeout(() => resolve({ status: "still_waiting" }), timeoutMs));
		const settled = (await Promise.race([submission.wait(context), timeout])) as Record<string, unknown>;
		if (settled.status !== "done") return settled;
		// The answer is an entry ID; the entry's model message holds the text.
		const page = await (await this.#root()).entries({}, 20, undefined, context);
		const entry = page.items.find((item) => (item as { id?: unknown }).id === settled.answer) as
			| { model?: Array<{ content: Array<{ type: string; text?: string }> }> }
			| undefined;
		const text = (entry?.model?.[0]?.content ?? []).map((part) => part.text ?? "").join("");
		return { status: "done", answer: text || `(entry ${String(settled.answer)} not found)` };
	}

	async state(): Promise<unknown> {
		const root = await this.#root();
		const live = (await this.#harness.snapshot(LiveDoc, root.id, context)) as { tools?: unknown[] } | undefined;
		const pending = await this.#db.all("SELECT request_id, command, sends FROM bridge_requests ORDER BY created_at");
		const log = await this.#db.all<{ at: number; text: string }>(
			"SELECT at, text FROM (SELECT * FROM spike_log ORDER BY seq DESC LIMIT 12) ORDER BY seq",
		);
		const alarm = await this.ctx.storage.getAlarm();
		return {
			bridgeSockets: this.ctx.getWebSockets("bridge").length,
			harnessWake: this.#harness.wake(),
			alarmInMs: alarm === null ? null : alarm - Date.now(),
			toolSlots: (live?.tools ?? []).map((slot) => {
				const { status, name, taskId } = slot as Record<string, unknown>;
				return { name, status, taskId };
			}),
			pendingBridgeRequests: pending,
			log: log.map((line) => `${new Date(line.at).toISOString().slice(11, 23)} ${line.text}`),
		};
	}

	// ─── Helpers ────────────────────────────────────────────────────────────────

	async #root() {
		return this.#harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	}

	async #send(requestId: string, command: string): Promise<void> {
		const sockets = this.ctx.getWebSockets("bridge");
		if (sockets.length === 0) {
			await this.#log(`request ${requestId.slice(0, 8)} waits: no bridge connected`);
			return;
		}
		for (const ws of sockets) ws.send(JSON.stringify({ type: "run", requestId, command }));
		await this.#db.run("UPDATE bridge_requests SET sends = sends + 1 WHERE request_id = ?", requestId);
	}

	async #forget(requestId: string, why: string): Promise<void> {
		await this.#db.run("DELETE FROM bridge_requests WHERE request_id = ?", requestId);
		for (const ws of this.ctx.getWebSockets("bridge")) ws.send(JSON.stringify({ type: "cancel", requestId }));
		await this.#log(`request ${requestId.slice(0, 8)} dropped: ${why}`);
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
		if (url.pathname === "/ask" && request.method === "POST") {
			const { text } = (await request.json()) as { text: string };
			return Response.json({ submissionId: await otto.ask(text, crypto.randomUUID()) });
		}
		if (url.pathname === "/answer") {
			const id = url.searchParams.get("id") ?? "";
			return Response.json(await otto.answer(id, Number(url.searchParams.get("timeoutMs") ?? 20_000)));
		}
		if (url.pathname === "/state") return Response.json(await otto.state());
		return new Response("Otto parked-tool spike: POST /ask, GET /answer?id=, GET /state, WS /bridge\n");
	},
};
