// The part of `ws` (8.21.0, a dependency of the bridge without bundled types) that `otto tui` and its tests use.
declare module "ws" {
	import type { Agent, IncomingMessage } from "node:http";
	import type { Socket } from "node:net";

	export class WebSocket {
		constructor(url: string, options?: { headers?: Record<string, string>; agent?: Agent });
		readonly readyState: number;
		binaryType: string;
		send: (data: Uint8Array) => void;
		close(code?: number, reason?: string): void;
		/** Destroys the connection at once, without the close handshake. */
		terminate(): void;
		ping(): void;
		on(event: "open" | "pong" | "close", listener: () => void): this;
		on(event: "error", listener: (error: Error) => void): this;
		once(event: "close", listener: () => void): this;
		addEventListener(type: string, listener: (event: never) => void): void;
		removeEventListener(type: string, listener: (event: never) => void): void;
		/** The TCP socket (tests pause it to play a peer that stops answering). */
		readonly _socket: Socket;
	}

	export class WebSocketServer {
		constructor(options: { port?: number; host?: string; autoPong?: boolean }, ready?: () => void);
		address(): { port: number };
		readonly clients: Set<WebSocket>;
		on(event: "connection", listener: (socket: WebSocket, request: IncomingMessage) => void): this;
		on(event: "listening", listener: () => void): this;
		close(done?: () => void): void;
	}
}
