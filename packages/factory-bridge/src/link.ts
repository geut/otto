import {
	encode,
	envFrame,
	type FactoryView,
	type JudgmentEvent,
	messageOutcome,
	newSayId,
	type OttoMessage,
	PROTOCOL_VERSION,
	parseEnvFrame,
	parseOttoMessage,
	type ReadResult,
	type RunResult,
	type SayId,
	type SayOutcome,
} from "@otto/core/protocol";
import { Agent } from "undici";
import { websocketScheme } from "./config.ts";
import type { Daemon, Laptop } from "./daemon.ts";
import { type Journal, JournalError, type RunEntry } from "./journal.ts";
import { displayUrl, redact, redactStrings } from "./redact.ts";

/** `online` once Otto has welcomed this connection. */
export type LinkStatus = "connecting" | "online" | "offline" | "stopped";

/** The part of a WebSocket the link uses, so tests can hand it their own. */
export interface LinkSocket {
	onopen: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
	onerror: (() => void) | null;
	send(data: string | Uint8Array<ArrayBuffer>): void;
	close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, headers: Record<string, string>) => LinkSocket;

/** Why no laptop session opens when the project's path can't be told to Otto (`Link#sendProject`). */
const PROJECT_HIDDEN =
	"Otto's laptop tools are unavailable: the path of the directory `otto link` runs in holds one of the bridge's " +
	"secrets. Start `otto link` in a directory whose path doesn't.";

/**
 * Straight to the address, never through a proxy. Node's own dispatcher may send a connection through `HTTP_PROXY`
 * (`NODE_USE_ENV_PROXY`), and a plaintext upgrade through a proxy shows the token to it: so a token in the clear,
 * allowed only to a loopback address, always takes this one.
 */
let direct: Agent | undefined;
const directAgent = (): Agent => {
	direct ??= new Agent();
	return direct;
};

/** Node's WebSocket (undici), behind the link's interface. It takes headers, unlike a browser's: the bridge presents its
 * Access token with them (#5). */
const nodeSocket: SocketFactory = (url, headers) => {
	// Anything but a parsed `wss:` counts as plaintext: a URL the check can't read goes direct too.
	const plaintext = websocketScheme(url) !== "wss:";
	const dispatcher = plaintext && Object.keys(headers).length > 0 ? directAgent() : undefined;
	const ws = new WebSocket(url, { headers, ...(dispatcher ? { dispatcher } : {}) });
	ws.binaryType = "arraybuffer";
	const socket: LinkSocket = {
		onopen: null,
		onmessage: null,
		onclose: null,
		onerror: null,
		send: (data) => ws.send(data),
		close: (code, reason) => ws.close(code, reason),
	};
	ws.onopen = () => socket.onopen?.();
	ws.onmessage = (event) => socket.onmessage?.({ data: event.data });
	ws.onclose = (event) => socket.onclose?.({ code: event.code, reason: event.reason });
	ws.onerror = () => socket.onerror?.();
	return socket;
};

/** Makes one of Otto's reads. Never throws. */
export type Reader = (name: string, params: unknown) => Promise<ReadResult>;

/** One run as it goes: its result, and how to stop it (a command; an action already sent can't be stopped). */
export type Running = { readonly result: Promise<RunResult>; cancel?(reason?: string): void };

/** Starts one of Otto's runs. Its result never rejects (a rejection counts as `interrupted`). */
export type Runner = (run: { requestId: string; action: string; params: unknown; deadline: number }) => Running;

/** The judgment events waiting for Otto's acknowledgment: the event follower's state keeps them. */
export interface JudgmentQueue {
	/** The judgment events waiting, oldest first. */
	pending(): readonly JudgmentEvent[];
	/** Otto acknowledged the one at `revision`: forget it. May throw when it can't be written. */
	delivered(revision: number): void;
}

export type LinkOptions = {
	readonly url: string;
	readonly journal: Journal;
	/** Judgment events to deliver: each is sent after every welcome until Otto acknowledges it. */
	readonly judgments?: JudgmentQueue;
	readonly headers?: Record<string, string>;
	readonly log?: (line: string) => void;
	/** Answers Otto's `read` messages. Without one, every read is refused. */
	readonly read?: Reader;
	/** Runs Otto's `run` messages, each request ID at most once (the journal keeps them). Without one, each is refused. */
	readonly run?: Runner;
	/** Where Otto's laptop tools work. Without one, each session Otto opens ends at once. */
	readonly laptop?: Laptop;
	/**
	 * Scrubs secrets (the factory token) from one string value. The link applies it, after scrubbing its own header
	 * values, to every string in a message before serializing it, and to every log line.
	 */
	readonly redact?: (text: string) => string;
	/**
	 * Whether a URL could carry the factory token once a client interprets it; such a URL is never dialled. Defaults to
	 * whether `redact` would change it.
	 */
	readonly holdsSecret?: (url: string) => boolean;
	readonly onStatus?: (status: LinkStatus) => void;
	readonly socket?: SocketFactory;
	/** The runtime answers `ping` with `pong` without waking Otto. */
	readonly pingEveryMs?: number;
	/** No `pong` by then: the link is dead, though no close came. */
	readonly pongWithinMs?: number;
	/** A close Otto doesn't answer by then is given up on. */
	readonly closeWithinMs?: number;
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
};

/**
 * The factory bridge's link to Otto: one WebSocket, dialled out, and dialled again after any drop. Says wait in the
 * journal until Otto answers them; each new connection sends them all again, and Otto's answer to a say it already
 * has is the same answer.
 */
export class Link {
	readonly #options: Required<Omit<LinkOptions, "headers" | "onStatus" | "holdsSecret" | "judgments" | "laptop">> &
		Pick<LinkOptions, "onStatus" | "judgments" | "laptop">;
	readonly #headers: Record<string, string>;
	readonly #shownUrl: string;
	/** Whether a URL holds the factory token, as is or once a client reads it. Such a URL is never dialled. */
	readonly #holdsToken: (url: string) => boolean;
	readonly #waiters = new Map<SayId, Set<(outcome: SayOutcome) => void>>();
	readonly #timers = new Set<ReturnType<typeof setTimeout>>();
	#socket: LinkSocket | undefined;
	/** The socket Otto welcomed at this bridge's protocol. Reads are answered only on it. */
	#welcomed: LinkSocket | undefined;
	/** The socket being dropped: nothing more it sends is handled, a late welcome included. */
	#dropping: LinkSocket | undefined;
	#status: LinkStatus = "stopped";
	#attempt = 0;
	#ping: ReturnType<typeof setInterval> | undefined;
	#pong: ReturnType<typeof setTimeout> | undefined;
	/** Whether the bridge reaches the factory, as it last learned: false until it knows. */
	#factoryReachable = false;
	/** The runs going in this process, by request ID. */
	readonly #running = new Map<string, Running>();
	/** The daemons of Otto's laptop sessions, by token. Each lives at most as long as the connection it was opened on. */
	readonly #daemons = new Map<string, Daemon>();
	/** Whether the last welcome's `project` left the directory out, because its path holds a secret. */
	#projectHidden = false;

	constructor(options: LinkOptions) {
		const headers = options.headers ?? {};
		// The headers carry the Access secret: no log line shows any of their values, whatever its source (a socket
		// error that quotes a header, or a peer that echoes one back in a close reason or a message).
		const secrets = Object.values(headers);
		const log = options.log ?? (() => {});
		const extra = options.redact ?? ((text: string) => text);
		// Every secret the bridge holds, together: the Access secret in the headers, and whatever `redact` scrubs.
		const scrub = (text: string) => extra(redact(text, secrets));
		this.#options = {
			socket: nodeSocket,
			read: async () => ({ ok: false, failure: { kind: "refused", reason: "this bridge makes no factory reads" } }),
			run: () => ({
				result: Promise.resolve({ ok: false, failure: { kind: "refused", reason: "this bridge runs nothing" } }),
			}),
			pingEveryMs: 30_000,
			pongWithinMs: 10_000,
			closeWithinMs: 3_000,
			retryMinMs: 500,
			retryMaxMs: 30_000,
			...options,
			redact: scrub,
			log: (line) => log(scrub(line)),
		};
		// The Access secret may sit in Otto's URL (it is hidden when shown); the factory token never may.
		// Without a `holdsSecret`, a URL that `redact` would change holds the token.
		this.#holdsToken = options.holdsSecret ?? ((url) => extra(url) !== url);
		this.#headers = headers;
		this.#shownUrl = scrub(displayUrl(options.url, secrets));
	}

	/**
	 * The redaction every string the link sends or logs goes through: its header values and `redact`'s secrets. A
	 * projection that must survive it unchanged checks against this.
	 */
	readonly redact = (text: string): string => this.#options.redact(text);

	get status(): LinkStatus {
		return this.#status;
	}

	/** Otto's URL as it may be shown: no user, password, query or header value in it. */
	get url(): string {
		return this.#shownUrl;
	}

	/** Says waiting for an answer. */
	get pending(): number {
		return this.#options.journal.pending().length;
	}

	start(): void {
		if (this.#status !== "stopped") return;
		// Factory actions an earlier process left running are sent again, with the same idempotency key: the factory gives
		// its first result, never a second command. (A command left running was journaled as interrupted, never rerun.)
		for (const entry of this.#options.journal.running()) {
			if (!this.#running.has(entry.requestId)) this.#execute(entry);
		}
		this.#connect();
	}

	stop(): void {
		const socket = this.#socket;
		this.#socket = undefined;
		this.#unwelcome();
		this.#stopPing();
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		// The bridge is going: a command it runs goes with it (its result says so), and isn't left running unwatched.
		for (const running of this.#running.values()) running.cancel?.("the bridge stopped while it ran");
		if (socket !== undefined) {
			Link.#detach(socket);
			try {
				socket.close(1000, "bridge stopped");
			} catch {}
		}
		this.#setStatus("stopped");
	}

	/**
	 * Say a line to Otto. It is kept in the journal until Otto answers, through drops and restarts. `forget` stops
	 * waiting here; the say itself stays, and Otto still answers it.
	 */
	say(text: string): { sayId: SayId; outcome: Promise<SayOutcome>; forget: () => void } {
		const sayId = newSayId();
		this.#options.journal.add({ sayId, text, at: Date.now() });
		let resolve!: (outcome: SayOutcome) => void;
		const outcome = new Promise<SayOutcome>((done) => (resolve = done));
		const waiters = this.#waiters.get(sayId) ?? new Set();
		waiters.add(resolve);
		this.#waiters.set(sayId, waiters);
		if (this.#status === "online") this.#send({ type: "say", sayId, text });
		return { sayId, outcome, forget: () => this.#waiters.get(sayId)?.delete(resolve) };
	}

	/**
	 * Send a judgment event the follower just recorded, if Otto is linked now. Otherwise it waits in the queue, and goes
	 * after the next welcome.
	 */
	judgment(event: JudgmentEvent): void {
		if (this.#status === "online") this.#sendJudgment(event);
	}

	/**
	 * Send a Factory view for Otto's Snapshot, if Otto is linked now. Whether it went: offline, it is dropped (the next
	 * welcome brings a newer one).
	 */
	view(view: FactoryView): boolean {
		if (this.#status !== "online") return false;
		this.#send({ type: "view", view });
		return true;
	}

	/** Tell Otto that a try at a Factory view gave none, if it is linked: its next welcome brings another try. */
	viewFailed(): void {
		if (this.#status === "online") this.#send({ type: "view_failed" });
	}

	/**
	 * The bridge's factory reach changed: tell Otto now if it is linked. Otto hears it again after every welcome, so a
	 * change while offline is never lost.
	 */
	factoryReach(reachable: boolean): void {
		if (reachable === this.#factoryReachable) return;
		this.#factoryReachable = reachable;
		if (this.#status === "online") this.#send({ type: "factory_reach", reachable });
	}

	#sendJudgment({
		revision,
		ticket,
		kind,
		identity,
		data,
		readAt,
		answeredAt,
		confirmation,
		issue,
		pullRequest,
	}: JudgmentEvent): void {
		// Only the event's fields: whatever else the queue keeps with it stays on the bridge.
		const links = {
			...(issue === undefined ? {} : { issue }),
			...(pullRequest === undefined ? {} : { pullRequest }),
		};
		const answered = answeredAt === undefined ? {} : { answeredAt };
		this.#send({
			type: "judgment",
			revision,
			ticket,
			kind,
			identity,
			data,
			readAt,
			...answered,
			...links,
			...(confirmation === undefined ? {} : { confirmation }),
		});
	}

	#connect(): void {
		this.#setStatus("connecting");
		const url = this.#options.url;
		if (this.#holdsToken(url) || Object.values(this.#headers).some(this.#holdsToken)) {
			// The URL or an Access header holds the factory token: dialling would hand it to whoever answers. Never print it.
			this.#options.log("won't connect to Otto: its URL or Access service token contains the factory token");
			this.stop();
			return;
		}
		let socket: LinkSocket;
		try {
			socket = this.#options.socket(url, this.#headers);
		} catch (error) {
			// The error may quote a header it refused: the log redacts it.
			this.#options.log(
				`can't connect to ${this.#shownUrl}: ${error instanceof Error ? error.message : String(error)}`,
			);
			this.#retry();
			return;
		}
		this.#socket = socket;
		socket.onopen = () => {
			if (socket !== this.#socket) return;
			socket.send(encode({ type: "hello", protocol: PROTOCOL_VERSION }));
			this.#startPing(socket);
		};
		socket.onmessage = (event) => this.#receive(socket, event.data);
		socket.onclose = (event) => this.#closed(socket, `closed (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
		// A close event always follows.
		socket.onerror = () => {};
	}

	#receive(socket: LinkSocket, data: unknown): void {
		if (socket !== this.#socket || socket === this.#dropping) return;
		if (data instanceof ArrayBuffer) {
			this.#receiveBytes(socket, data);
			return;
		}
		if (typeof data !== "string") {
			this.#options.log("ignored a message that is neither text nor bytes");
			return;
		}
		const raw = data;
		if (raw === "pong") {
			clearTimeout(this.#pong);
			this.#pong = undefined;
			return;
		}
		const message = parseOttoMessage(raw);
		// Redacted before it is cut short: a cut could split a secret, and its prefix would then go unredacted.
		if (message === undefined)
			// A fixed line, without the payload: escapes in it (JSON's \u, say) could hide a secret from redaction.
			this.#options.log(`ignored a message that isn't Otto's (${raw.length} characters)`);
		else this.#handle(socket, message);
	}

	/** Bytes for the daemon of one of Otto's laptop sessions. */
	#receiveBytes(socket: LinkSocket, data: ArrayBuffer): void {
		const frame = parseEnvFrame(data);
		if (frame === undefined || socket !== this.#welcomed) {
			this.#options.log(`ignored ${data.byteLength} bytes that aren't for a laptop session`);
			return;
		}
		const daemon = this.#daemons.get(frame.token);
		if (daemon !== undefined) daemon.write(frame.bytes);
		else this.#send({ type: "env_end", token: frame.token, reason: "the laptop has no such session" });
	}

	/**
	 * Tell Otto the directory its laptop tools work in. Otto resolves paths under it, so it goes exactly as it is or not
	 * at all: redacted, it would name another directory, and a write would land there. When it holds a secret, Otto gets
	 * `/` and no session opens (`#openDaemon`), so nothing runs anywhere.
	 */
	#sendProject(): void {
		const { laptop, redact, log } = this.#options;
		if (laptop === undefined) return;
		const hidden = redact(laptop.cwd) !== laptop.cwd;
		if (hidden && !this.#projectHidden) log(PROJECT_HIDDEN);
		this.#projectHidden = hidden;
		this.#send({ type: "project", cwd: hidden ? "/" : laptop.cwd });
	}

	/** Start the daemon of a laptop session. What it says goes only to the connection that opened it. */
	#openDaemon(token: string): void {
		if (this.#daemons.has(token)) return;
		// Closing removes a session here first, so nothing of it is sent after that.
		const ifOpen = (then: () => void) => {
			if (this.#daemons.get(token) === daemon) then();
		};
		let daemon: Daemon;
		try {
			const { laptop } = this.#options;
			if (laptop === undefined) throw new Error("this bridge offers no laptop tools");
			if (this.#projectHidden) throw new Error(PROJECT_HIDDEN);
			daemon = laptop.open(token, {
				data: (bytes) => ifOpen(() => this.#sendBytes(envFrame(token, bytes))),
				log: (text) => ifOpen(() => this.#send({ type: "env_log", token, text })),
				end: (reason) =>
					ifOpen(() => {
						this.#daemons.delete(token);
						this.#options.log(`laptop session ended: ${reason}`);
						this.#send({ type: "env_end", token, reason });
					}),
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : "the laptop's daemon couldn't be started";
			this.#send({ type: "env_end", token, reason });
			return;
		}
		this.#daemons.set(token, daemon);
	}

	/** No connection is welcomed now: the laptop sessions opened on it end, and the commands they run stop. */
	#unwelcome(): void {
		this.#welcomed = undefined;
		for (const daemon of this.#daemons.values()) daemon.close();
		this.#daemons.clear();
	}

	#sendBytes(bytes: Uint8Array<ArrayBuffer>): void {
		try {
			this.#welcomed?.send(bytes);
		} catch {
			// Closing: its sessions end with it.
		}
	}

	#handle(socket: LinkSocket, message: OttoMessage): void {
		switch (message.type) {
			case "welcome": {
				if (message.protocol !== PROTOCOL_VERSION) {
					// An Otto of another version: stay offline, and try again later (it may be upgraded meanwhile).
					this.#options.log(`Otto speaks protocol ${message.protocol}; this bridge speaks ${PROTOCOL_VERSION}`);
					this.#drop(socket, "protocol mismatch");
					return;
				}
				this.#welcomed = socket;
				this.#attempt = 0;
				this.#setStatus("online");
				// First, so Otto knows whether the factory can be reached before anything else this connection brings.
				this.#send({ type: "factory_reach", reachable: this.#factoryReachable });
				this.#sendProject();
				const pending = this.#options.journal.pending();
				if (pending.length > 0) this.#options.log(`sending ${pending.length} unanswered say(s) again`);
				for (const { sayId, text } of pending) this.#send({ type: "say", sayId, text });
				const judgments = this.#options.judgments?.pending() ?? [];
				if (judgments.length > 0) this.#options.log(`sending ${judgments.length} judgment event(s) to Otto`);
				for (const event of judgments) this.#sendJudgment(event);
				return;
			}
			case "judged":
				try {
					this.#options.judgments?.delivered(message.revision);
				} catch (error) {
					// Still delivered: sent again later, Otto finds the same submission and acknowledges it again.
					this.#options.log(error instanceof Error ? error.message : "the event state can't be written");
				}
				return;
			case "answer":
			case "unanswered":
				this.#settle(message.sayId, messageOutcome(message));
				return;
			case "refused":
				this.#options.log(`Otto refused a message: ${message.reason}`);
				// Before a welcome, a refusal is of the hello: the handshake failed (an Otto of another protocol, say).
				// Drop the connection and try again later, as for a welcome at another version.
				if (socket !== this.#welcomed) this.#drop(socket, "Otto refused the handshake");
				return;
			case "read": {
				// Only a connection Otto welcomed at this protocol may make the bridge read the factory.
				if (socket !== this.#welcomed) {
					this.#options.log("ignored a read before Otto's welcome");
					return;
				}
				const { requestId, read, params } = message;
				void this.#options
					.read(read, params)
					.catch((): ReadResult => ({ ok: false, failure: { kind: "factory_unreachable" } }))
					.then((result) => {
						// The connection that asked is gone: its result goes nowhere else.
						if (socket !== this.#socket || socket !== this.#welcomed) return;
						this.#send({ type: "read_result", requestId, result });
					});
				return;
			}
			case "run": {
				// Only a connection Otto welcomed at this protocol may make the bridge act.
				if (socket !== this.#welcomed) {
					this.#options.log("ignored a run before Otto's welcome");
					return;
				}
				const { requestId, action, params, deadline } = message;
				const kept = this.#options.journal.run(requestId);
				// Done: its result again, never a second run. Running: its result goes once it is known.
				if (kept?.status === "done") this.#send({ type: "result", requestId, result: kept.result });
				if (kept !== undefined) return;
				let entry: RunEntry;
				try {
					entry = this.#options.journal.begin({ requestId, action, params, deadline });
				} catch (error) {
					// Not kept, so it can't be kept from running twice: it doesn't run at all.
					this.#options.log(error instanceof Error ? error.message : "the journal can't be written");
					const reason = "the bridge can't keep it in its journal, so it didn't run it";
					this.#send({ type: "result", requestId, result: { ok: false, failure: { kind: "refused", reason } } });
					return;
				}
				if (deadline <= Date.now()) {
					const reason = "its deadline had passed when it came, so it didn't run";
					this.#finished(requestId, { ok: false, failure: { kind: "refused", reason } });
					return;
				}
				// Otto was told no directory for it, so it couldn't check what the command would touch there.
				if (action === "command" && this.#projectHidden) {
					this.#finished(requestId, { ok: false, failure: { kind: "refused", reason: PROJECT_HIDDEN } });
					return;
				}
				this.#execute(entry);
				return;
			}
			case "ack":
				if (socket !== this.#welcomed) return;
				try {
					this.#options.journal.ack(message.requestId);
				} catch (error) {
					// Still acknowledged: kept a while longer, it is pruned with the next write.
					this.#options.log(error instanceof Error ? error.message : "the journal can't be written");
				}
				return;
			case "env_open":
				// Only a connection Otto welcomed at this protocol may start anything here.
				if (socket === this.#welcomed) this.#openDaemon(message.token);
				else this.#options.log("ignored a laptop session before Otto's welcome");
				return;
			case "env_close": {
				if (socket !== this.#welcomed) return;
				const daemon = this.#daemons.get(message.token);
				this.#daemons.delete(message.token);
				daemon?.close();
				return;
			}
			case "cancel": {
				if (socket !== this.#welcomed) return;
				const running = this.#running.get(message.requestId);
				// A factory action already sent can't be called back: its result is kept, as for any run.
				if (running?.cancel === undefined) return;
				this.#options.log(`stopping request ${message.requestId}: Otto cancelled it`);
				running.cancel();
				return;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	/** Start a journaled run. Its result is journaled, then sent to Otto if it is linked; else Otto's resend pulls it. */
	#execute(entry: RunEntry): void {
		const { requestId, action, params, deadline } = entry;
		let running: Running;
		try {
			running = this.#options.run({ requestId, action, params, deadline });
		} catch {
			running = {
				result: Promise.resolve({ ok: false, failure: { kind: "refused", reason: "it couldn't be started" } }),
			};
		}
		this.#running.set(requestId, running);
		this.#options.log(`running request ${requestId} (${action.slice(0, 64)})`);
		void running.result
			.catch((): RunResult => ({ ok: false, failure: { kind: "interrupted", detail: "the run failed" } }))
			.then((result) => {
				this.#running.delete(requestId);
				this.#finished(requestId, result);
			});
	}

	#finished(requestId: string, raw: RunResult): void {
		// Redacted before it is kept: a kept result is sent again after a restart, when the redactor may no longer know a
		// token the factory echoed (it was replaced, or removed from this machine).
		const result = redactStrings(raw, this.#options.redact);
		try {
			this.#options.journal.finish(requestId, result);
		} catch (error) {
			// Kept in memory: a resend in this process still gets it.
			this.#options.log(error instanceof JournalError ? error.message : "the journal can't be written");
		}
		this.#options.log(`request ${requestId} ${result.ok ? "done" : `ended: ${result.failure.kind}`}`);
		if (this.#status === "online") this.#send({ type: "result", requestId, result });
	}

	#settle(sayId: SayId, outcome: SayOutcome): void {
		// An answer to a say already answered (it was sent twice) finds nothing.
		try {
			this.#options.journal.remove(sayId);
		} catch (error) {
			// Still answered: it may be sent again after a restart, and Otto's answer to it is the same.
			this.#options.log(error instanceof Error ? error.message : "the journal can't be written");
		}
		const waiters = this.#waiters.get(sayId);
		this.#waiters.delete(sayId);
		for (const resolve of waiters ?? []) resolve(outcome);
	}

	#send(message: Parameters<typeof encode>[0]): void {
		try {
			// Whatever the message holds, no secret crosses the link. Each string is scrubbed before the message is
			// serialized, so the frame stays valid JSON.
			this.#socket?.send(encode(redactStrings(message, this.#options.redact)));
		} catch {
			// Closing: the next connection sends the journal again.
		}
	}

	/** Close a link we believe is dead. */
	#drop(socket: LinkSocket, why: string): void {
		if (socket !== this.#socket) return;
		this.#options.log(`dropping the link: ${why}`);
		this.#dropping = socket;
		this.#unwelcome();
		this.#stopPing();
		try {
			socket.close(4001, why);
		} catch {}
		// A close Otto never answers would leave the socket in CLOSING forever (spikes/parked-tool): reconnect anyway.
		this.#later(this.#options.closeWithinMs, () => this.#closed(socket, "close not answered"));
	}

	#closed(socket: LinkSocket, why: string): void {
		if (socket !== this.#socket) return;
		Link.#detach(socket);
		this.#socket = undefined;
		this.#unwelcome();
		this.#stopPing();
		// A failed attempt closes too: say so only when a link that was up went down.
		if (this.#status === "online") this.#options.log(`link ${why}`);
		this.#retry();
	}

	#retry(): void {
		this.#setStatus("offline");
		const { retryMinMs, retryMaxMs } = this.#options;
		const ceiling = Math.min(retryMaxMs, retryMinMs * 2 ** this.#attempt);
		this.#attempt += 1;
		// Jitter, so a fleet of bridges doesn't come back in step.
		this.#later(ceiling / 2 + (Math.random() * ceiling) / 2, () => this.#connect());
	}

	#startPing(socket: LinkSocket): void {
		this.#stopPing();
		this.#ping = setInterval(() => {
			if (socket !== this.#socket) return;
			try {
				socket.send("ping");
			} catch {}
			this.#pong ??= setTimeout(() => this.#drop(socket, "no pong"), this.#options.pongWithinMs);
		}, this.#options.pingEveryMs);
	}

	#stopPing(): void {
		clearInterval(this.#ping);
		clearTimeout(this.#pong);
		this.#ping = undefined;
		this.#pong = undefined;
	}

	#later(ms: number, run: () => void): void {
		const timer = setTimeout(() => {
			this.#timers.delete(timer);
			run();
		}, ms);
		this.#timers.add(timer);
	}

	#setStatus(status: LinkStatus): void {
		if (status === this.#status) return;
		this.#status = status;
		this.#options.onStatus?.(status);
	}

	static #detach(socket: LinkSocket): void {
		socket.onopen = null;
		socket.onmessage = null;
		socket.onclose = null;
		socket.onerror = null;
	}
}
