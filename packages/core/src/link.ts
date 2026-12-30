import { RemoteError, type Transport, type TransportEvents } from "@earendil-works/pi-env";
import type { FactoryReads } from "./factory.ts";
import { type LaptopPort, NO_BRIDGE_CONNECTED } from "./laptop.ts";
import type { Otto } from "./otto.ts";
import type { BridgeRuns, Resends } from "./parked.ts";
import {
	type BridgeMessage,
	type CancelMessage,
	envFrame,
	type OttoMessage,
	outcomeMessage,
	PROTOCOL_VERSION,
	parseBridgeMessage,
	parseEnvFrame,
	type ReadName,
	type ReadResult,
	type RunMessage,
	type SayId,
} from "./protocol.ts";

/** The close code for a bridge socket of another protocol. */
export const PROTOCOL_MISMATCH_CODE = 4003;

/**
 * How long a factory read waits for the bridge's result. Longer than the bridge's own wait on the factory (5 s), so a
 * slow factory shows as `factory_unreachable`, and short enough that a silent bridge never holds Otto's run for long.
 */
export const READ_TIMEOUT_MS = 8_000;

/** Why a laptop call failed when the bridge's link went away under it. The model reads it. */
const LINK_DROPPED =
	"The factory bridge's link to the laptop dropped before this call ended. A command it was running there is stopped, " +
	"and may have partly run.";

/**
 * The bridge connection a message came on, as the host keeps it. Its welcome must outlive hibernation, so the host
 * keeps it with the socket (beside a Durable Object's attachment, say).
 */
export interface BridgePeer {
	/** Whether Otto welcomed this connection at its protocol. */
	readonly welcomed: boolean;
	/** Mark this connection welcomed. */
	welcome(): void;
	/**
	 * Keep what this connection's bridge last said of the factory: whether it reaches it. The host keeps it with the
	 * socket, beside its welcome, so it outlives hibernation, and tells Otto (`Otto.setFactoryReachable`).
	 */
	reportFactory(reachable: boolean): void;
	/** Keep the directory this connection's bridge runs in with the socket, so it outlives hibernation. */
	reportProject(cwd: string): void;
	/** Close this connection. */
	close(code: number, reason: string): void;
}

export type BridgeLinkOptions = {
	/**
	 * Whether a welcomed bridge connection is open now, one a read can go to. The host answers: it knows its sockets,
	 * their welcomes and their logins. With none, a read fails at once.
	 */
	readonly linked: () => boolean;
	/**
	 * The directory the bridge that takes laptop calls runs in, as it last reported (`BridgePeer.reportProject`): the one
	 * the open sessions are on, else the linked one. None: no laptop tools.
	 */
	readonly project?: () => string | undefined;
	/** The directory the bridge a `run` goes to now runs in, as it last reported; `project` when not given. */
	readonly runsCwd?: () => string | undefined;
	/** Hands a binary message to the bridge socket the open sessions are on. Says whether it took it. */
	readonly sendBytes?: (data: Uint8Array<ArrayBuffer>) => boolean;
	/** How long a read waits for its result before it fails as `bridge_unreachable`. */
	readonly readTimeoutMs?: number;
};

/**
 * Otto's half of the factory bridge's link, for any host: it reads the bridge's messages and answers them. `send` goes
 * to whichever bridge socket is open when the answer is ready, which may be a newer one than the say came on.
 *
 * It is also Otto's port to the factory ({@link FactoryReads}): a read goes to the bridge as a `read` message (the host
 * sends it only on a welcomed bridge socket), and settles on the `read_result` with its request ID, whichever welcomed
 * socket brings it.
 *
 * It is the port of Otto's parked calls too ({@link BridgeRuns}): a call's `run` goes out when a bridge is linked, every
 * pending one goes out again after each welcome, and a `result` wakes its call and is acknowledged (`ack`).
 *
 * And it is the port of Otto's laptop tools ({@link LaptopPort}): each session is a daemon on the bridge's machine, its
 * bytes in binary messages headed by the session's token.
 */
export class BridgeLink implements FactoryReads, BridgeRuns, LaptopPort {
	readonly #otto: Otto;
	readonly #send: (message: OttoMessage) => unknown;
	readonly #linked: () => boolean;
	readonly #readTimeoutMs: number;
	readonly #project: () => string | undefined;
	readonly #runsCwd: () => string | undefined;
	readonly #sendBytes: (data: Uint8Array<ArrayBuffer>) => boolean;
	/** Open laptop sessions, by token: where each one's bytes go. */
	readonly #sessions = new Map<string, TransportEvents>();
	/** Says this process already waits on: a say sent again meanwhile needs no second wait. */
	readonly #waiting = new Set<SayId>();
	/** Welcome handoffs in flight: from claiming the resends to retracting the claims of those skipped. */
	readonly #handoffs = new Set<Promise<void>>();
	/** Reads waiting for their result, by request ID. */
	readonly #reads = new Map<string, (result: ReadResult) => void>();

	/**
	 * `send` hands a message to the bridge socket open now. It answers `false` when no socket took it (none was open, or
	 * it closed meanwhile), or throws: a parked call's `run` then counts as never sent.
	 */
	constructor(otto: Otto, send: (message: OttoMessage) => unknown, options: BridgeLinkOptions) {
		this.#otto = otto;
		this.#send = send;
		this.#linked = options.linked;
		this.#readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
		this.#project = options.project ?? (() => undefined);
		this.#runsCwd = options.runsCwd ?? this.#project;
		this.#sendBytes = options.sendBytes ?? (() => false);
	}

	/** Ask the bridge for a factory read. Never throws: no bridge, or no result in time, is `bridge_unreachable`. */
	read(name: ReadName, params?: Record<string, string>): Promise<ReadResult> {
		if (!this.#linked()) return Promise.resolve(unreachable("no bridge is linked"));
		const requestId = crypto.randomUUID();
		return new Promise<ReadResult>((resolve) => {
			const timer = setTimeout(() => settle(unreachable("the bridge didn't answer in time")), this.#readTimeoutMs);
			const settle = (result: ReadResult) => {
				clearTimeout(timer);
				this.#reads.delete(requestId);
				resolve(result);
			};
			this.#reads.set(requestId, settle);
			try {
				this.#send({ type: "read", requestId, read: name, ...(params === undefined ? {} : { params }) });
			} catch {
				settle(unreachable("no bridge is linked"));
			}
		});
	}

	/** Whether a welcomed bridge socket is open now, as the host says. */
	linked(): boolean {
		return this.#linked();
	}

	/** The directory the laptop tools work in; undefined when no bridge can take a call. */
	project(): string | undefined {
		return this.#project();
	}

	/** The directory the bridge a parked call goes to runs in (see {@link BridgeRuns.cwd}). */
	cwd(): string | undefined {
		return this.#runsCwd();
	}

	/** Whether a laptop session is open: closing its bridge socket would fail its call. */
	inSession(): boolean {
		return this.#sessions.size > 0;
	}

	/**
	 * The bridge socket the laptop sessions are on is gone (closed, failed, or replaced by a newer one): their calls fail
	 * now, saying so. The bridge stops their daemons by itself.
	 */
	dropSessions(): void {
		for (const token of [...this.#sessions.keys()]) this.#endSession(token, LINK_DROPPED);
	}

	/** Start a daemon serving `token` on the bridge's machine. Rejects at once when no bridge is linked. */
	async openSession(token: string, events: TransportEvents): Promise<Transport> {
		this.#sessions.set(token, events);
		if (!this.#linked() || !this.#trySend({ type: "env_open", token })) {
			this.#sessions.delete(token);
			throw new RemoteError({ code: "unknown", message: NO_BRIDGE_CONNECTED });
		}
		return {
			write: (data) => {
				// No socket took it: the daemon will never answer, so the call fails now.
				if (!this.#sendBytes(envFrame(token, data))) this.#endSession(token, LINK_DROPPED);
			},
			close: () => {
				// Ended by the bridge already: nothing to close.
				if (this.#sessions.delete(token)) this.#trySend({ type: "env_close", token });
			},
		};
	}

	#endSession(token: string, reason: string): void {
		const events = this.#sessions.get(token);
		this.#sessions.delete(token);
		events?.end(reason);
	}

	/** Bytes from a session's daemon. */
	#receiveBytes(raw: ArrayBuffer, peer: BridgePeer): void {
		if (!peer.welcomed) return void this.#send({ type: "refused", reason: "not welcomed: say hello first" });
		const frame = parseEnvFrame(raw);
		if (frame === undefined) return void this.#send({ type: "refused", reason: "not a laptop session's bytes" });
		const events = this.#sessions.get(frame.token);
		if (events !== undefined) {
			events.data(frame.bytes);
			return;
		}
		// A session this process never opened (Otto restarted since) or closed already: the bridge ends its daemon.
		this.#trySend({ type: "env_close", token: frame.token });
	}

	/** Send a parked call's `run` or `cancel` to the bridge. Says whether a socket took it; else it is dropped. */
	send(message: RunMessage | CancelMessage): boolean {
		return this.#trySend(message);
	}

	#trySend(message: OttoMessage): boolean {
		try {
			return this.#send(message) !== false;
		} catch {
			// No socket took it: a `run` goes out again after the next welcome, and a `cancel` finds nothing to stop then.
			return false;
		}
	}

	/**
	 * A host calls it once this link can send, after Otto opened. A bridge welcomed before the process stopped may still
	 * be linked, and says no hello: it gets the cancels of the requests withdrawn lately, which may have found no link
	 * while Otto opened, or been stored just before the process stopped.
	 */
	async resume(): Promise<void> {
		if (this.#linked()) await this.#handOver("cancels");
	}

	/** Resolves once no welcome's handoff is in flight (see {@link BridgeRuns.settled}). */
	async settled(): Promise<void> {
		while (this.#handoffs.size > 0) await Promise.allSettled([...this.#handoffs]);
	}

	/** `#resend`, which `settled` waits for. */
	async #handOver(which: Resends): Promise<void> {
		const handoff = this.#resend(which);
		this.#handoffs.add(handoff);
		try {
			await handoff;
		} finally {
			this.#handoffs.delete(handoff);
		}
	}

	/** Claim the resends, hand over those whose deadline hasn't passed, and retract the claims of the others. */
	async #resend(which: Resends): Promise<void> {
		// Not read (Otto's storage failed): they go out after the next welcome.
		const runs = await this.#otto.pendingRuns(which).catch(() => []);
		// The deadline again at the handoff: it may have passed while they were read. One past it isn't handed over.
		const skipped: string[] = [];
		for (const run of runs) {
			const cwd = this.#runsCwd();
			// Refused by a hard limit it breaks by now. Neither refused nor
			// let through (Otto's storage failed, or its deadline passed during the check): this handoff's claim is retracted.
			const refused = run.type === "run" && (await this.#otto.refuseRun(run, cwd).catch(() => undefined));
			if (refused) this.send({ type: "cancel", requestId: run.requestId });
			else if (refused === undefined) skipped.push(run.requestId);
			else if (run.type === "run" && run.deadline <= this.#otto.harnessNow()) skipped.push(run.requestId);
			// Checked where another bridge ran, or none has said: it goes out once the bridge linked now has.
			else if (run.type === "run" && run.action === "command" && (cwd === undefined || this.#runsCwd() !== cwd))
				skipped.push(run.requestId);
			// No socket took it (it closed during the handoff): its claim is retracted too, so it isn't counted as sent.
			else if (!this.send(run) && run.type === "run") skipped.push(run.requestId);
		}
		// Not retracted (Otto's storage failed): they count as sent, so their calls say the outcome is unknown.
		await this.#otto.skippedRuns(skipped).catch(() => {});
	}

	/**
	 * Handle one message from `peer`. Says are answered later, through `send`; the promise settles once the say is
	 * admitted. A judgment event is acknowledged (`judged`) once admitted, before the promise settles. Only a peer welcomed at this protocol gets anything admitted: a bridge of another protocol is refused and
	 * closed, so nothing it sends after its hello is taken, and a message before the welcome is refused.
	 */
	async receive(raw: string | ArrayBuffer, peer: BridgePeer): Promise<void> {
		if (typeof raw !== "string") return this.#receiveBytes(raw, peer);
		const message = parseBridgeMessage(raw);
		if (message === undefined) return void this.#send({ type: "refused", reason: "not a bridge message" });
		if (message.type === "hello") {
			if (message.protocol !== PROTOCOL_VERSION) {
				this.#send({ type: "refused", reason: `protocol ${message.protocol}; Otto speaks ${PROTOCOL_VERSION}` });
				peer.close(PROTOCOL_MISMATCH_CODE, "protocol mismatch");
				return;
			}
			peer.welcome();
			// The bridge ended the sessions of its earlier connection: the next laptop call starts a new daemon.
			this.dropSessions();
			this.#send({ type: "welcome", protocol: PROTOCOL_VERSION });
			// The cancels of requests withdrawn lately go first (again after each welcome, so one a dropped socket lost isn't lost). Every request a parked call still waits on goes out again, under the same request ID: the bridge runs each
			// once, and sends a result it kept again. Marked sent before it is handed over. A command waits for the bridge's `project`: it is checked against the hard limits there.
			return this.#handOver(this.#runsCwd() === undefined ? "actions" : "all");
		}
		if (!peer.welcomed) return void this.#send({ type: "refused", reason: "not welcomed: say hello first" });
		return this.#handle(message, peer);
	}

	async #handle(message: Exclude<BridgeMessage, { type: "hello" }>, peer: BridgePeer): Promise<void> {
		switch (message.type) {
			case "say": {
				const { sayId, text } = message;
				if (this.#waiting.has(sayId)) return;
				this.#waiting.add(sayId);
				void this.#otto
					.say({ sayId, text })
					.then(
						(outcome) => outcomeMessage({ sayId, outcome }),
						// Not an outcome: Otto failed (its storage, say). The bridge keeps the say and sends it again.
						() => undefined,
					)
					.then((reply) => {
						this.#waiting.delete(sayId);
						if (reply !== undefined) this.#send(reply);
					});
				return;
			}
			case "judgment": {
				const { type: _type, ...event } = message;
				// Acknowledged once stored, not once answered: the bridge forgets it then. Not stored (Otto's storage failed):
				// no acknowledgment, so the bridge keeps it and sends it again after its next welcome.
				await this.#otto.judge(event).then(
					() => this.#send({ type: "judged", revision: event.revision }),
					() => {},
				);
				return;
			}
			case "view":
				// Written into the Snapshot and nothing more. No answer (the bridge sends a newer one before long), and a
				// failed write is dropped the same way.
				await this.#otto.refreshView(message.view).catch(() => {});
				return;
			case "view_failed":
				// Not answered, like a view: the next one, or the next failure, comes before long.
				await this.#otto.viewFailed().catch(() => {});
				return;
			case "factory_reach":
				peer.reportFactory(message.reachable);
				return;
			case "result": {
				const { requestId, result } = message;
				// A result no call waits on (taken already, past its deadline, stopped) is acknowledged `unknown_request`, so
				// the bridge forgets it. Not delivered (Otto's storage failed): no acknowledgment, and it comes again.
				await this.#otto.deliverRun(requestId, result).then(
					(outcome) => this.#send({ type: "ack", requestId, outcome }),
					() => {},
				);
				return;
			}
			case "read_result":
				// A result nothing waits on (it came too late, or twice) is dropped.
				this.#reads.get(message.requestId)?.(message.result);
				return;
			case "project":
				peer.reportProject(message.cwd);
				return this.#handOver("commands");
			case "env_log":
				this.#sessions.get(message.token)?.log(message.text);
				return;
			case "env_end":
				this.#endSession(message.token, message.reason);
				return;
			default: {
				const _exhaustive: never = message;
			}
		}
	}
}

const unreachable = (detail: string): ReadResult => ({ ok: false, failure: { kind: "bridge_unreachable", detail } });
