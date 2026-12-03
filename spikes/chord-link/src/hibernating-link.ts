// PROTOTYPE, throwaway. A Chord `Link` over a WebSocket accepted with the hibernation API (`ctx.acceptWebSocket`).
//
// Chord's own `webSocketLink` (chord src/link/websocket.ts:31-71) listens with `addEventListener("message" | "close")`.
// A hibernatable WebSocket never fires those: the runtime calls the Durable Object's `webSocketMessage` and
// `webSocketClose` instead. `Link` is a public, 4-method interface (chord src/link/link.ts:4-17, "Adapters only move
// bytes"), so this adapter is the documented extension point, not a patch: the Durable Object feeds it.

import type { Link } from "@earendil-works/chord";

export class HibernatingLink implements Link {
	readonly #socket: WebSocket;
	#closed = false;
	#listener: ((message: Uint8Array) => void) | undefined;
	#queued: Uint8Array[] = [];
	#closeListener: (() => void) | undefined;

	constructor(socket: WebSocket) {
		this.#socket = socket;
	}

	send(message: Uint8Array): void {
		if (this.#closed) return;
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

	/** `webSocketMessage`: one frame. A text frame is no message of Chord's protocol: it closes the link, as Chord's does. */
	deliver(data: ArrayBuffer | string): void {
		if (this.#closed) return;
		if (typeof data === "string") return this.close();
		const message = new Uint8Array(data);
		if (this.#listener === undefined) this.#queued.push(message);
		else this.#listener(message);
	}

	/** `webSocketClose` / `webSocketError`, or our own close. */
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
