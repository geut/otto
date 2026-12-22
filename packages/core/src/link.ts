import type { FactoryReads } from "./factory.ts";
import type { Otto } from "./otto.ts";
import type { BridgeRuns } from "./parked.ts";
import {
	type BridgeMessage,
	type CancelMessage,
	type OttoMessage,
	outcomeMessage,
	PROTOCOL_VERSION,
	parseBridgeMessage,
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
	/** Close this connection. */
	close(code: number, reason: string): void;
}

export type BridgeLinkOptions = {
	/**
	 * Whether a welcomed bridge connection is open now, one a read can go to. The host answers: it knows its sockets,
	 * their welcomes and their logins. With none, a read fails at once.
	 */
	readonly linked: () => boolean;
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
 */
export class BridgeLink implements FactoryReads, BridgeRuns {
	readonly #otto: Otto;
	readonly #send: (message: OttoMessage) => unknown;
	readonly #linked: () => boolean;
	readonly #readTimeoutMs: number;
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

	/** Send a parked call's `run` or `cancel` to the bridge. Says whether a socket took it; else it is dropped. */
	send(message: RunMessage | CancelMessage): boolean {
		try {
			return this.#send(message) !== false;
		} catch {
			// No socket took it: a `run` goes out again after the next welcome, and a `cancel` finds nothing to stop then.
			return false;
		}
	}

	/** Resolves once no welcome's handoff is in flight (see {@link BridgeRuns.settled}). */
	async settled(): Promise<void> {
		while (this.#handoffs.size > 0) await Promise.allSettled([...this.#handoffs]);
	}

	/** Claim the resends, hand over those whose deadline hasn't passed, and retract the claims of the others. */
	async #resend(): Promise<void> {
		// Not read (Otto's storage failed): they go out after the next welcome.
		const runs = await this.#otto.pendingRuns().catch(() => []);
		// The deadline again at the handoff: it may have passed while they were read. One past it isn't handed over.
		const skipped: string[] = [];
		for (const run of runs) {
			if (run.type === "run" && run.deadline <= this.#otto.harnessNow()) skipped.push(run.requestId);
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
		const message = parseBridgeMessage(raw);
		if (message === undefined) return void this.#send({ type: "refused", reason: "not a bridge message" });
		if (message.type === "hello") {
			if (message.protocol !== PROTOCOL_VERSION) {
				this.#send({ type: "refused", reason: `protocol ${message.protocol}; Otto speaks ${PROTOCOL_VERSION}` });
				peer.close(PROTOCOL_MISMATCH_CODE, "protocol mismatch");
				return;
			}
			peer.welcome();
			this.#send({ type: "welcome", protocol: PROTOCOL_VERSION });
			// The cancels of requests withdrawn lately go first (again after each welcome, so one a dropped socket lost isn't lost). Every request a parked call still waits on goes out again, under the same request ID: the bridge runs each
			// once, and sends a result it kept again. Marked sent before it is handed over.
			const handoff = this.#resend();
			this.#handoffs.add(handoff);
			try {
				await handoff;
			} finally {
				this.#handoffs.delete(handoff);
			}
			return;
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
			case "status":
				// Routine: written into the Snapshot and nothing more. No answer (the bridge sends a newer one after later
				// events), and a failed write is dropped the same way.
				await this.#otto.refreshStatus(message.data).catch(() => {});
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
			default: {
				const _exhaustive: never = message;
			}
		}
	}
}

const unreachable = (detail: string): ReadResult => ({ ok: false, failure: { kind: "bridge_unreachable", detail } });
