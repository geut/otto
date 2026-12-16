import type { Link } from "@earendil-works/chord";

/**
 * A Chord `Link` over a WebSocket accepted with the hibernation API. Chord's `webSocketLink` listens for the socket's
 * events, which a hibernatable socket never fires: the object feeds this link from `webSocketMessage` and
 * `webSocketClose` instead (spikes/chord-link).
 */
export class HibernatingLink implements Link {
	readonly #socket: WebSocket;
	readonly #refuse: () => boolean;
	#closed = false;
	#listener: ((message: Uint8Array) => void) | undefined;
	#queued: Uint8Array[] = [];
	#closeListener: (() => void) | undefined;

	/**
	 * `refuse` is asked before each send: true means the socket must carry nothing more (its Access login ended), and
	 * whoever answers so has closed it. The message is dropped, and the link ends.
	 */
	constructor(socket: WebSocket, refuse: () => boolean = () => false) {
		this.#socket = socket;
		this.#refuse = refuse;
	}

	send(message: Uint8Array): void {
		if (this.#closed) return;
		if (this.#refuse()) {
			this.ended();
			return;
		}
		try {
			this.#socket.send(message);
		} catch {
			this.close();
		}
	}

	onMessage(listener: (message: Uint8Array) => void): void {
		if (this.#closed) return;
		this.#listener = listener;
		for (const message of this.#queued.splice(0)) {
			if (this.#closed) return;
			listener(message);
		}
	}

	close(): void {
		if (this.#closed) return;
		this.ended();
		try {
			this.#socket.close(1000, "link closed");
		} catch {}
	}

	onClose(listener: () => void): void {
		if (this.#closed) listener();
		else this.#closeListener = listener;
	}

	/** A frame arrived. A text frame is no Chord message: it closes the link, as Chord's own adapter does. */
	deliver(data: ArrayBuffer | string): void {
		if (this.#closed) return;
		if (typeof data === "string") {
			this.close();
			return;
		}
		const message = new Uint8Array(data);
		if (this.#listener === undefined) this.#queued.push(message);
		else this.#listener(message);
	}

	/** The socket closed or failed (or this end closed it). */
	ended(): void {
		if (this.#closed) return;
		this.#closed = true;
		const listener = this.#closeListener;
		this.#listener = undefined;
		this.#closeListener = undefined;
		this.#queued = [];
		listener?.();
	}
}
