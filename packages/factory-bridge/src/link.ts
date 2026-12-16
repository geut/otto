import {
	encode,
	messageOutcome,
	newSayId,
	type OttoMessage,
	PROTOCOL_VERSION,
	parseOttoMessage,
	type SayId,
	type SayOutcome,
} from "@otto/core/protocol";
import { Agent } from "undici";
import { websocketScheme } from "./config.ts";
import type { Journal } from "./journal.ts";
import { displayUrl, redact } from "./redact.ts";

/** `online` once Otto has welcomed this connection. */
export type LinkStatus = "connecting" | "online" | "offline" | "stopped";

/** The part of a WebSocket the link uses, so tests can hand it their own. */
export interface LinkSocket {
	onopen: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
	onerror: (() => void) | null;
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, headers: Record<string, string>) => LinkSocket;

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

export type LinkOptions = {
	readonly url: string;
	readonly journal: Journal;
	readonly headers?: Record<string, string>;
	readonly log?: (line: string) => void;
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
	readonly #options: Required<Omit<LinkOptions, "headers" | "onStatus">> & Pick<LinkOptions, "onStatus">;
	readonly #headers: Record<string, string>;
	readonly #shownUrl: string;
	/** The header values, which no log line shows. */
	readonly #secrets: readonly string[];
	readonly #waiters = new Map<SayId, Set<(outcome: SayOutcome) => void>>();
	readonly #timers = new Set<ReturnType<typeof setTimeout>>();
	#socket: LinkSocket | undefined;
	#status: LinkStatus = "stopped";
	#attempt = 0;
	#ping: ReturnType<typeof setInterval> | undefined;
	#pong: ReturnType<typeof setTimeout> | undefined;

	constructor(options: LinkOptions) {
		const headers = options.headers ?? {};
		// The headers carry the Access secret: no log line shows any of their values, whatever its source (a socket
		// error that quotes a header, or a peer that echoes one back in a close reason or a message).
		const secrets = Object.values(headers);
		const log = options.log ?? (() => {});
		this.#options = {
			socket: nodeSocket,
			pingEveryMs: 30_000,
			pongWithinMs: 10_000,
			closeWithinMs: 3_000,
			retryMinMs: 500,
			retryMaxMs: 30_000,
			...options,
			log: (line) => log(redact(line, secrets)),
		};
		this.#headers = headers;
		this.#secrets = secrets;
		this.#shownUrl = displayUrl(options.url, secrets);
	}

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
		this.#connect();
	}

	stop(): void {
		const socket = this.#socket;
		this.#socket = undefined;
		this.#stopPing();
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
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

	#connect(): void {
		this.#setStatus("connecting");
		let socket: LinkSocket;
		try {
			socket = this.#options.socket(this.#options.url, this.#headers);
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
		if (socket !== this.#socket) return;
		const raw =
			typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : undefined;
		if (raw === undefined) {
			this.#options.log("ignored a message that is neither text nor bytes");
			return;
		}
		if (raw === "pong") {
			clearTimeout(this.#pong);
			this.#pong = undefined;
			return;
		}
		const message = parseOttoMessage(raw);
		// Redacted before it is cut short: a cut could split a secret, and its prefix would then go unredacted.
		if (message === undefined)
			this.#options.log(`ignored a message that isn't Otto's: ${redact(raw, this.#secrets).slice(0, 120)}`);
		else this.#handle(message);
	}

	#handle(message: OttoMessage): void {
		switch (message.type) {
			case "welcome": {
				this.#attempt = 0;
				this.#setStatus("online");
				const pending = this.#options.journal.pending();
				if (pending.length > 0) this.#options.log(`sending ${pending.length} unanswered say(s) again`);
				for (const { sayId, text } of pending) this.#send({ type: "say", sayId, text });
				return;
			}
			case "answer":
			case "unanswered":
				this.#settle(message.sayId, messageOutcome(message));
				return;
			case "refused":
				this.#options.log(`Otto refused a message: ${message.reason}`);
				return;
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	#settle(sayId: SayId, outcome: SayOutcome): void {
		// An answer to a say already answered (it was sent twice) finds nothing.
		this.#options.journal.remove(sayId);
		const waiters = this.#waiters.get(sayId);
		this.#waiters.delete(sayId);
		for (const resolve of waiters ?? []) resolve(outcome);
	}

	#send(message: Parameters<typeof encode>[0]): void {
		try {
			this.#socket?.send(encode(message));
		} catch {
			// Closing: the next connection sends the journal again.
		}
	}

	/** Close a link we believe is dead. */
	#drop(socket: LinkSocket, why: string): void {
		if (socket !== this.#socket) return;
		this.#options.log(`dropping the link: ${why}`);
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
