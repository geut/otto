import { DurableObject } from "cloudflare:workers";
import type { Host } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, InMemoryCredentialStore, type Models } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { Report, Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
	BridgeLink,
	type BridgeRuns,
	type FactoryReads,
	githubClient,
	type LinearToken,
	linearClient,
	notionClient,
	Otto,
	type OttoPrincipal,
	parseDailyBudget,
	parseModelRef,
	type ReplacedLinearToken,
} from "@otto/core";
import { encode, type OttoMessage } from "@otto/core/protocol";
import { type AccessEnv, type Caller, callerFrom } from "./access.ts";
import { alarmTime, digestDue, EXPIRED, isExpired, resetDue, socketDue } from "./expiry.ts";
import { HibernatingLink } from "./hibernating-link.ts";
import { chordPrincipal, vapidSubject } from "./push.ts";

/** While the Harness has work, the alarm comes back this often, so work a lost instance left is picked up. */
const HEARTBEAT_MS = 60_000;
const BRIDGE = "bridge";
/**
 * The tag of Chord sockets (`/chord`): a Chord link is open only while `otto tui` runs or the phone app is open, as it
 * keeps the object awake.
 */
export const CHORD = "chord";
/** Where the object keeps the `https:` origin it was last reached at. */
const ORIGIN = "otto:origin";
/** Where the object keeps its Linear token: only the Linear client reads it. */
const LINEAR_TOKEN = "otto:linear-token";
/** Where it keeps the replaced ones until they expire, so they stay scrubbed from replies across restarts. */
const LINEAR_REPLACED_TOKENS = "otto:linear-replaced-tokens";

/**
 * What a socket keeps across hibernation: its Access caller, and for a bridge socket whether Otto welcomed it at its
 * protocol and whether its bridge last said it reaches the factory. Both sit beside the caller, never in its place.
 */
type Attachment = Caller & { readonly welcomed?: true; readonly factoryReachable?: boolean };

export type Env = AccessEnv & {
	readonly OTTO: DurableObjectNamespace<OttoObject>;
	/** `provider/model-id`; default Sonnet 5.5. */
	readonly OTTO_MODEL?: string;
	/** Otto's daily budget in tokens until the owner sets one with `/budget <n>`; default 2,000,000. */
	readonly OTTO_DAILY_BUDGET_TOKENS?: string;
	/** A secret: the owner's Anthropic key. */
	readonly ANTHROPIC_API_KEY?: string;
	/** The phone app's files (`packages/phone/dist`), served only through the Worker, after Access. */
	readonly ASSETS?: Fetcher;
	/**
	 * A secret: the owner's fine-grained, read-only GitHub token (`github_pat_...`), for Otto's GitHub read tools. Never a
	 * var. Without it, or with another kind of token, only those tools fail.
	 */
	readonly OTTO_GITHUB_TOKEN?: string;
	/** The GitHub REST API's origin; default `https://api.github.com`. Tests point it at a fake on loopback. */
	readonly OTTO_GITHUB_API_URL?: string;
	/**
	 * A secret: the API token of the owner's Notion internal integration (an internal connection), with only the Read
	 * content capability, for Otto's Notion read tools. Never a var. Without it, or with another kind of token, only
	 * those tools fail.
	 */
	readonly OTTO_NOTION_TOKEN?: string;
	/** Notion's REST API origin; default `https://api.notion.com`. Tests point it at a fake on loopback. */
	readonly OTTO_NOTION_API_URL?: string;
	/**
	 * Secrets: the client ID and client secret of the owner's Linear OAuth app, with client credentials turned on, for
	 * Otto's Linear read tools. Never vars. Without both, or with a wrong one, only those tools fail.
	 */
	readonly OTTO_LINEAR_CLIENT_ID?: string;
	readonly OTTO_LINEAR_CLIENT_SECRET?: string;
	/** Linear's API origin; default `https://api.linear.app`. Tests point it at a fake on loopback. */
	readonly OTTO_LINEAR_API_URL?: string;
	/**
	 * `"true"` lets push subscriptions with an `http:` endpoint on a loopback address be kept and pushed to. Tests only,
	 * for a fake push service (as `OTTO_GITHUB_API_URL` is): a real push service is `https:`.
	 */
	readonly OTTO_PUSH_ALLOW_LOOPBACK_HTTP?: string;
};

/**
 * Otto, hosted in a Durable Object. The factory bridge holds a hibernatable WebSocket to it; the runtime answers the
 * bridge's pings, so an idle Otto hibernates with the socket open. Its alarm wakes it when the Harness has work, and
 * when an open socket's Access login ends: Access checks a socket only when it opens, so the object closes it (ADR-0001).
 * It also wakes it at 00:00 UTC to start the daily budget's new day, once, and the object hibernates again,
 * and at the Digest's scheduled times, to post it.
 * `otto tui` (with the bridge's token) and the phone app (with the owner's login) hold Otto's Conversation over a Chord
 * link at `/chord` while they run; the same login rules apply to it.
 */
export class OttoObject extends DurableObject<Env> {
	#otto!: Otto;
	#link!: BridgeLink;
	/** When the Harness last asked to be woken (its sleeps and heartbeat); `undefined` when it needs nothing. */
	#harnessAt: number | undefined;
	#chord!: Host<OttoPrincipal>;
	/** This instance's Chord links, by socket. A Chord socket missing here outlived the instance that ran its link. */
	readonly #chordLinks = new Map<WebSocket, HibernatingLink>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		void ctx.blockConcurrencyWhile(async () => {
			// A fallback before anything can throw: an object whose open fails is started again by its alarm.
			const fallback = Date.now() + HEARTBEAT_MS;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);

			// The factory read tools read through the bridge's link, which exists only once Otto is open.
			const factory: FactoryReads = { read: (name, params) => this.#link.read(name, params) };
			// Parked calls go through the same link. A call the Harness resumes while Otto opens finds no link yet: nothing
			// is linked then, and its request goes out after the bridge's next welcome.
			const runs: BridgeRuns = {
				linked: () => this.#link?.linked() ?? false,
				send: (message) => this.#link?.send(message) ?? false,
				settled: async () => this.#link?.settled(),
			};
			this.#otto = await Otto.open({
				factory,
				runs,
				// The object reads GitHub itself, so it reads while the laptop sleeps. A bad token or origin fails only the
				// GitHub tools, each time one runs; the client checks them before any request.
				github: githubClient({
					fetch: (input, init) => fetch(input, init),
					token: env.OTTO_GITHUB_TOKEN,
					apiUrl: env.OTTO_GITHUB_API_URL,
				}),
				// Notion too: a missing or refused token or a bad origin fails only the Notion tools.
				notion: notionClient({
					fetch: (input, init) => fetch(input, init),
					token: env.OTTO_NOTION_TOKEN,
					apiUrl: env.OTTO_NOTION_API_URL,
				}),
				// And Linear, with a token Otto requests itself and keeps in the object's storage across restarts.
				linear: linearClient({
					fetch: (input, init) => fetch(input, init),
					store: {
						get: () => ctx.storage.kv.get<LinearToken>(LINEAR_TOKEN),
						put: (token) => ctx.storage.kv.put(LINEAR_TOKEN, token),
						clear: () => ctx.storage.kv.delete(LINEAR_TOKEN),
						replaced: () => ctx.storage.kv.get<ReplacedLinearToken[]>(LINEAR_REPLACED_TOKENS) ?? [],
						putReplaced: (tokens) => ctx.storage.kv.put(LINEAR_REPLACED_TOKENS, tokens),
					},
					clientId: env.OTTO_LINEAR_CLIENT_ID,
					clientSecret: env.OTTO_LINEAR_CLIENT_SECRET,
					apiUrl: env.OTTO_LINEAR_API_URL,
				}),
				// Pushes go from the object to the browser's push service. The VAPID contact is the owner's email, or the
				// origin the owner last reached Otto at.
				push: {
					fetch: (input, init) => fetch(input, init),
					subject: () => vapidSubject(env.OTTO_OWNER_EMAIL, this.ctx.storage.kv.get<string>(ORIGIN)),
					allowLoopbackHttp: env.OTTO_PUSH_ALLOW_LOOPBACK_HTTP === "true",
				},
				storage: await openDurableObjectSqliteStorage(ctx.storage),
				models: await this.models(),
				model: parseModelRef(env.OTTO_MODEL),
				dailyBudgetTokens: parseDailyBudget(env.OTTO_DAILY_BUDGET_TOKENS),
				now: () => Date.now() + this.clockOffset(),
				harnessNow: () => Date.now() + this.harnessClockOffset(),
				wakeHost: (wake) =>
					this.#arm(wake).catch((error: unknown) => {
						// A missing alarm could strand work: reset, and arm again on the next start.
						ctx.abort("Otto's alarm could not be set");
						throw error;
					}),
				onReport: (report) => this.#report(report),
			});
			this.#link = new BridgeLink(this.#otto, (message) => this.#sendToBridge(message), {
				linked: () => this.ctx.getWebSockets(BRIDGE).some((ws) => this.#readable(ws)),
			});
			this.#chord = await this.#otto.serveConversation({
				onError: (error) => console.error("otto: chord", JSON.stringify(error, errorFields)),
			});
			// Armed while Otto opened, before it read its budget's day: now the reset it next needs is known.
			await this.#setAlarm();
			// Woken from hibernation with the bridge's socket open: what it last said of the factory is in its attachment.
			this.#reachChanged();
		});
	}

	/** Otto, once the object has opened it. */
	protected get otto(): Otto {
		return this.#otto;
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

	/**
	 * How far ahead of the object's clock Otto's daily budget reads its UTC day, and the Digest its times: none. Tests
	 * move it ahead, to reach midnight or a Digest without waiting.
	 */
	protected clockOffset(): number {
		return 0;
	}

	/**
	 * How far ahead of the object's clock the Harness's clock reads, which parked calls' deadlines are on: none. Tests
	 * move it ahead, to reach a deadline without waiting. Read synchronously: the Harness asks for it inside its commits.
	 */
	protected harnessClockOffset(): number {
		return 0;
	}

	/** Arm the alarm for the Harness's wake-up as it stands, on the object's clock (after `harnessClockOffset` moved). */
	protected async armHarnessWake(): Promise<void> {
		await this.#arm(this.#otto.wake());
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		// The Worker says who is calling, after verifying their Access login. Nobody else reaches the object.
		const caller = callerFrom(request);
		if (!caller) return new Response("No verified caller", { status: 403 });
		// The owner's origin, for the VAPID contact when no owner email is set.
		const origin = new URL(request.url).origin;
		if (origin.startsWith("https:") && this.ctx.storage.kv.get<string>(ORIGIN) !== origin) {
			this.ctx.storage.kv.put(ORIGIN, origin);
		}
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		if (new URL(request.url).pathname === "/chord") {
			// Tagged `chord`, not by role: it is no bridge link, so it never replaces the bridge's socket. Its caller is
			// kept as any socket's is, so its login's end closes it too.
			this.ctx.acceptWebSocket(server, [CHORD]);
			server.serializeAttachment(caller);
			if (!this.#closeIfExpired(server)) {
				// Each send checks the login first: nothing goes out on an expired socket.
				const link = new HibernatingLink(server, () => this.#closeIfExpired(server));
				this.#chordLinks.set(server, link);
				this.#chord.accept(link, { principal: chordPrincipal(caller, this.env) }, BACKGROUND_CONTEXT);
			}
			await this.#setAlarm();
			return new Response(null, { status: 101, webSocket: client });
		}
		const older = this.ctx.getWebSockets(BRIDGE);
		// The role as a tag and the caller as the attachment: both survive hibernation.
		this.ctx.acceptWebSocket(server, [caller.role]);
		server.serializeAttachment(caller);
		// A login can end between the Worker's check and here: such a socket closes at once, and replaces nothing.
		const expired = this.#closeIfExpired(server);
		// One bridge per Otto: a new connection means the old one is stale. The owner's sockets stay.
		if (caller.role === BRIDGE && !expired) {
			for (const old of older) {
				// Its welcome goes now, its caller stays: a socket still closing takes no read.
				const oldCaller = this.callerOf(old);
				if (oldCaller !== undefined) old.serializeAttachment(oldCaller);
				try {
					old.close(4000, "replaced by a newer bridge connection");
				} catch {
					// Closing already.
				}
			}
			this.#reachChanged();
		}
		// The alarm comes back when this login ends, so the socket closes then even if it stays idle.
		await this.#setAlarm();
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Who holds a socket and when their Access login ends, as the Worker verified it on connect. */
	protected callerOf(ws: WebSocket): Caller | undefined {
		const attachment = ws.deserializeAttachment() as Attachment | null;
		return attachment === null ? undefined : { role: attachment.role, expiresAt: attachment.expiresAt };
	}

	/** Whether Otto welcomed this bridge socket at its protocol. Kept with the socket, so it outlives hibernation. */
	#welcomed(ws: WebSocket): boolean {
		return (ws.deserializeAttachment() as Attachment | null)?.welcomed === true;
	}

	/** Mark this socket welcomed, keeping its caller. Its bridge hasn't said yet whether it reaches the factory. */
	#welcome(ws: WebSocket): void {
		const caller = this.callerOf(ws);
		if (caller !== undefined) ws.serializeAttachment({ ...caller, welcomed: true } satisfies Attachment);
		this.#reachChanged();
	}

	/** Keep what this welcomed bridge socket's bridge last said of the factory, beside its caller and welcome. */
	#reportFactory(ws: WebSocket, reachable: boolean): void {
		const caller = this.callerOf(ws);
		if (caller === undefined || !this.#welcomed(ws)) return;
		ws.serializeAttachment({ ...caller, welcomed: true, factoryReachable: reachable } satisfies Attachment);
		this.#reachChanged();
	}

	/**
	 * Tell Otto whether the factory can be reached now: a bridge socket a read may go to, whose bridge last said it
	 * reaches the factory. Called whenever a bridge socket is welcomed, reports, closes, is replaced or its login ends,
	 * and when the object starts. `gone` is a socket closing now, whatever its state still says.
	 */
	#reachChanged(gone?: WebSocket): void {
		this.#otto.setFactoryReachable(
			this.ctx
				.getWebSockets(BRIDGE)
				.some(
					(ws) =>
						ws !== gone &&
						this.#readable(ws) &&
						(ws.deserializeAttachment() as Attachment | null)?.factoryReachable === true,
				),
		);
	}

	/**
	 * Whether a factory read may go to this socket: the bridge's (never an owner's or a Chord link), open (not replaced or
	 * closing), welcomed at Otto's protocol, and on a login that hasn't expired.
	 */
	#readable(ws: WebSocket): boolean {
		const caller = this.callerOf(ws);
		return (
			this.ctx.getTags(ws).includes(BRIDGE) &&
			caller?.role === BRIDGE &&
			ws.readyState === WebSocket.OPEN &&
			this.#welcomed(ws) &&
			!isExpired(caller, Date.now())
		);
	}

	override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		// A login that has ended may have been revoked: its message is not handled.
		if (this.#closeIfExpired(ws)) return;
		if (this.ctx.getTags(ws).includes(CHORD)) {
			const link = this.#chordLinks.get(ws);
			// Chord's link state lives in memory: a socket that outlived its instance has none. Close it so the peer redials.
			if (link === undefined) return ws.close(4001, "chord link state lost; reconnect");
			return link.deliver(raw);
		}
		// Only the bridge speaks the link's protocol; the owner's clients (TUI, phone) bring their own later.
		if (this.callerOf(ws)?.role !== BRIDGE) return;
		// A socket closing already (refused for its protocol, say) has nothing more admitted.
		if (ws.readyState !== WebSocket.OPEN) return;
		const welcomed = () => this.#welcomed(ws);
		await this.#link.receive(raw, {
			get welcomed() {
				return welcomed();
			},
			welcome: () => this.#welcome(ws),
			reportFactory: (reachable) => this.#reportFactory(ws, reachable),
			close: (code, reason) => {
				try {
					ws.close(code, reason);
				} catch {
					// Closing already.
				}
			},
		});
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		this.#endChord(ws);
		this.#reachChanged(ws);
		// Finish the close handshake ourselves: a hibernatable socket doesn't, and the bridge would hang in CLOSING
		// (spikes/parked-tool). 1005 and 1006 can't be sent back, and a socket that's already gone throws.
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
		} catch {}
	}

	override async webSocketError(ws: WebSocket): Promise<void> {
		this.#endChord(ws);
		this.#reachChanged(ws);
	}

	#endChord(ws: WebSocket): void {
		this.#chordLinks.get(ws)?.ended();
		this.#chordLinks.delete(ws);
	}

	override async alarm(): Promise<void> {
		for (const ws of this.ctx.getWebSockets()) this.#closeIfExpired(ws);
		// At 00:00 UTC the budget's new day starts (a no-op on any other alarm the same day). It runs no model and arms no
		// wake-up: the Harness's own wake-up decides below whether it runs.
		await this.#otto.resetIfDue();
		// The Harness's own wake-up runs it, and it arms the alarm again. One only for sockets doesn't wake the Harness:
		// `resume()` arms its heartbeat, which would keep an idle object coming back.
		if (this.#harnessAt !== undefined && this.#harnessAt <= Date.now()) await this.#otto.resume();
		// The Digest, when it is due: after the Harness's work, which its read of the factory (seconds, at most) doesn't
		// hold up. A quiet one runs no model and sends no push, so it doesn't arm the Harness's wake-up either.
		await this.#otto.digestIfDue();
		await this.#setAlarm();
	}

	/**
	 * Whether the bridge's socket, whose login has expired, may close now. The one place this is decided. Always yes
	 * until the remote environment (#6) exists: then a remote-environment session in progress runs to its end first
	 * (ADR-0001), and the alarm checks a socket kept open this way again later.
	 */
	protected bridgeMayClose(_ws: WebSocket): boolean {
		return true;
	}

	/**
	 * Whether this socket, whose login has expired, may close now: the bridge's link as it decides; any other always,
	 * a Chord link too, though it holds the bridge's token: `otto tui` dials again through Access.
	 */
	#mayClose(ws: WebSocket): boolean {
		return !this.ctx.getTags(ws).includes(BRIDGE) || this.bridgeMayClose(ws);
	}

	/** Close the socket if its Access login has expired and it may close now. Says whether it did. */
	#closeIfExpired(ws: WebSocket): boolean {
		if (!isExpired(this.callerOf(ws), Date.now()) || !this.#mayClose(ws)) return false;
		try {
			ws.close(EXPIRED.code, EXPIRED.reason);
		} catch {
			// Closing already.
		}
		// A Chord link on it ends now, not when the peer answers the close: Chord sends nothing more on it.
		this.#endChord(ws);
		this.#reachChanged();
		return true;
	}

	/** Send `message` to the bridge. Says whether a socket took it: a parked call's `run` that none took was never sent. */
	#sendToBridge(message: OttoMessage): boolean {
		const text = encode(message);
		// A read, a parked call's `run` or `cancel`, and the `ack` of a result go only to a welcomed, open bridge socket on
		// a login that hasn't ended: a socket that replaced the one a result came on, before its hello, gets no `ack` (its
		// bridge ignores one then). An answer or a refusal goes to whichever bridge socket is there.
		const answerable =
			message.type === "read" || message.type === "run" || message.type === "cancel" || message.type === "ack";
		let taken = false;
		for (const ws of this.ctx.getWebSockets(BRIDGE)) {
			if (answerable && !this.#readable(ws)) continue;
			// Never on an expired login: the bridge sends the say again once it has reconnected, and gets this answer.
			if (this.#closeIfExpired(ws)) continue;
			try {
				ws.send(text);
				taken = true;
			} catch {
				// Closing already: the bridge sends its says again when it reconnects, and Otto its pending requests.
			}
		}
		return taken;
	}

	#report(report: Report): void {
		console.error(`otto: ${report.kind}`, report.error);
		// The Harness closed itself. Starting the object again reopens it; the bridge reconnects and sends its says again.
		if (report.kind === "storage_failed") this.ctx.abort("Otto's storage failed");
	}

	async #arm(wake: Wake): Promise<void> {
		const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
		// The Harness's sleeps are on its own clock: moved to the object's.
		const at = wake.at === undefined ? undefined : wake.at - this.harnessClockOffset();
		this.#harnessAt = heartbeat === undefined || at === undefined ? (heartbeat ?? at) : Math.min(heartbeat, at);
		await this.#setAlarm();
	}

	/**
	 * The alarm at the earliest of the Harness's wake-up, the open sockets' login ends, the next Digest (at once if
	 * its time has passed and it isn't posted yet), and the daily budget's reset: the 00:00 UTC ending the ledger's day, at once if that has passed and the ledger hasn't moved on (so an idle object
	 * wakes once a day for it, and an arming just after midnight never skips it). An open socket whose login has already
	 * ended keeps it: the alarm comes back at once to close it, or, if the bridge keeps it open for now, a
	 * heartbeat later to ask again. Never postponed to the Harness's wake-up.
	 */
	async #setAlarm(): Promise<void> {
		const now = Date.now();
		// A socket closing already (by us or by the other side) is done with.
		const open = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
		const at = alarmTime(this.#harnessAt, [
			...open.map((ws) => socketDue(this.callerOf(ws), now, () => this.#mayClose(ws), HEARTBEAT_MS)),
			// `#otto` is unset while it opens (its first wake-up comes before): the next midnight until then.
			resetDue(now, this.#otto?.nextReset(), this.clockOffset()),
			digestDue(now, this.#otto?.nextDigest(), this.clockOffset()),
		]);
		if (at === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}
}

/** A Chord host error as JSON, its errors with their messages. */
function errorFields(_key: string, value: unknown): unknown {
	return value instanceof Error ? value.message : value;
}
