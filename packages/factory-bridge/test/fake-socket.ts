import { parseBridgeMessage } from "@otto/core/protocol";
import type { LinkSocket, SocketFactory } from "../src/link.ts";

/** A socket the test plays Otto on. */
export class FakeSocket implements LinkSocket {
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	readonly sent: string[] = [];
	/** The binary messages sent so far: the laptop sessions' bytes. */
	readonly bytes: Uint8Array<ArrayBuffer>[] = [];
	closedWith: number | undefined;
	/** Otto answers the close handshake. */
	answersClose = true;

	readonly headers: Record<string, string>;

	constructor(headers: Record<string, string>) {
		this.headers = headers;
	}

	send(data: string | Uint8Array<ArrayBuffer>): void {
		if (typeof data === "string") this.sent.push(data);
		else this.bytes.push(data);
	}

	close(code = 1000): void {
		this.closedWith = code;
		if (this.answersClose) queueMicrotask(() => this.onclose?.({ code, reason: "" }));
	}

	/** Bridge messages sent so far, pings and factory reach reports left out (`reaches()` has those). */
	messages() {
		return this.#parsed().filter((message) => message?.type !== "factory_reach");
	}

	/** What the bridge said of the factory so far, each `factory_reach` in order. */
	reaches(): boolean[] {
		return this.#parsed().flatMap((message) => (message?.type === "factory_reach" ? [message.reachable] : []));
	}

	#parsed() {
		return this.sent.filter((data) => data !== "ping").map((data) => parseBridgeMessage(data));
	}

	open(): void {
		this.onopen?.();
	}

	receive(message: object | string): void {
		if (message instanceof ArrayBuffer) {
			this.onmessage?.({ data: message });
			return;
		}
		this.onmessage?.({ data: typeof message === "string" ? message : JSON.stringify(message) });
	}

	drop(code = 1006): void {
		this.onclose?.({ code, reason: "" });
	}
}

export function fakeSockets() {
	const sockets: FakeSocket[] = [];
	const factory: SocketFactory = (_url, headers) => {
		const socket = new FakeSocket(headers);
		sockets.push(socket);
		return socket;
	};
	return {
		sockets,
		factory,
		get last(): FakeSocket {
			const socket = sockets.at(-1);
			if (socket === undefined) throw new Error("no socket yet");
			return socket;
		},
	};
}
