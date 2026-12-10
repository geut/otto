import type { Otto } from "./otto.ts";
import { type BridgeMessage, type OttoMessage, PROTOCOL_VERSION, parseBridgeMessage } from "./protocol.ts";

/**
 * Otto's half of the factory bridge's link, for any host: it reads the bridge's messages and answers them. `send` goes
 * to whichever bridge socket is open when the answer is ready, which may be a newer one than the say came on.
 */
export class BridgeLink {
	readonly #otto: Otto;
	readonly #send: (message: OttoMessage) => void;
	/** Says this process already waits on: a say sent again meanwhile needs no second wait. */
	readonly #waiting = new Set<string>();

	constructor(otto: Otto, send: (message: OttoMessage) => void) {
		this.#otto = otto;
		this.#send = send;
	}

	/** Handle one message. Says are answered later, through `send`; the promise settles once the say is admitted. */
	async receive(raw: string | ArrayBuffer): Promise<void> {
		const message = parseBridgeMessage(raw);
		if (message === undefined) return this.#send({ type: "refused", reason: "not a bridge message" });
		return this.#handle(message);
	}

	async #handle(message: BridgeMessage): Promise<void> {
		switch (message.type) {
			case "hello":
				if (message.protocol !== PROTOCOL_VERSION) {
					return this.#send({
						type: "refused",
						reason: `protocol ${message.protocol}; Otto speaks ${PROTOCOL_VERSION}`,
					});
				}
				return this.#send({ type: "welcome", protocol: PROTOCOL_VERSION });
			case "say": {
				const { sayId, text } = message;
				if (this.#waiting.has(sayId)) return;
				this.#waiting.add(sayId);
				void this.#otto
					.say(sayId, text)
					.then(
						(outcome): OttoMessage =>
							outcome.kind === "answer"
								? { type: "answer", sayId, text: outcome.text }
								: {
										type: "unanswered",
										sayId,
										reason: outcome.reason,
										...(outcome.detail ? { detail: outcome.detail } : {}),
									},
						// Not an outcome: Otto failed (its storage, say). The bridge keeps the say and sends it again.
						() => undefined,
					)
					.then((reply) => {
						this.#waiting.delete(sayId);
						if (reply !== undefined) this.#send(reply);
					});
				return;
			}
		}
	}
}
