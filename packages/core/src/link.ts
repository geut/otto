import type { FactoryReads } from "./factory.ts";
import type { Otto } from "./otto.ts";
import {
	type BridgeMessage,
	type OttoMessage,
	outcomeMessage,
	PROTOCOL_VERSION,
	parseBridgeMessage,
	type ReadName,
	type ReadResult,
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
 */
export class BridgeLink implements FactoryReads {
	readonly #otto: Otto;
	readonly #send: (message: OttoMessage) => void;
	readonly #linked: () => boolean;
	readonly #readTimeoutMs: number;
	/** Says this process already waits on: a say sent again meanwhile needs no second wait. */
	readonly #waiting = new Set<SayId>();
	/** Reads waiting for their result, by request ID. */
	readonly #reads = new Map<string, (result: ReadResult) => void>();

	constructor(otto: Otto, send: (message: OttoMessage) => void, options: BridgeLinkOptions) {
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

	/**
	 * Handle one message from `peer`. Says are answered later, through `send`; the promise settles once the say is
	 * admitted. A judgment event is acknowledged (`judged`) once admitted, before the promise settles. Only a peer welcomed at this protocol gets anything admitted: a bridge of another protocol is refused and
	 * closed, so nothing it sends after its hello is taken, and a message before the welcome is refused.
	 */
	async receive(raw: string | ArrayBuffer, peer: BridgePeer): Promise<void> {
		const message = parseBridgeMessage(raw);
		if (message === undefined) return this.#send({ type: "refused", reason: "not a bridge message" });
		if (message.type === "hello") {
			if (message.protocol !== PROTOCOL_VERSION) {
				this.#send({ type: "refused", reason: `protocol ${message.protocol}; Otto speaks ${PROTOCOL_VERSION}` });
				peer.close(PROTOCOL_MISMATCH_CODE, "protocol mismatch");
				return;
			}
			peer.welcome();
			return this.#send({ type: "welcome", protocol: PROTOCOL_VERSION });
		}
		if (!peer.welcomed) return this.#send({ type: "refused", reason: "not welcomed: say hello first" });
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
