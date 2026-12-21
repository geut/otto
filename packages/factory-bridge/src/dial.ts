// Otto's Chord endpoint, dialed: `otto tui` holds a link over it while it runs, and `otto say` says a line over it when
// no `otto link` is running. Chord's core only: nothing here loads its app kit.
import { Agent } from "node:http";
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { WebSocket } from "ws";
import { websocketScheme } from "./config.ts";
import { displayUrl } from "./redact.ts";
import type { Dialed } from "./tui/otto-link.ts";

/**
 * Otto's Chord endpoint, on the same origin as its bridge endpoint (`ws://localhost:8787/bridge`), as a WebSocket URL:
 * `http:` and `https:`, which the bridge takes too, become `ws:` and `wss:`.
 */
export function chordUrl(bridgeUrl: string): string {
	const url = new URL("/chord", bridgeUrl);
	const scheme = websocketScheme(bridgeUrl);
	if (scheme !== undefined) url.protocol = scheme;
	return url.href;
}

export type DialOptions = {
	/** Sent on the upgrade: the bridge's Access service token, or none. */
	readonly headers?: Record<string, string>;
	/** How often the socket pings Otto. */
	readonly pingEveryMs?: number;
	/**
	 * A socket that hears nothing from Otto for this long (no pong, no message, no completed handshake) is dead: it is
	 * destroyed without a close handshake, so its `closed` settles and the bridge dials again.
	 */
	readonly deadAfterMs?: number;
	/** How long a close waits for Otto's side of the close handshake before destroying the socket. */
	readonly closeWithinMs?: number;
};

/**
 * Dials Otto's object and gives the Chord link over that socket. `closed` settles once the socket closed, also when
 * Otto stops answering without closing it (the watchdog destroys it) and within `closeWithinMs` of `close`.
 */
export function dialOtto(url: string, options: DialOptions = {}): Dialed {
	const { headers = {}, pingEveryMs = 5_000, deadAfterMs = 15_000, closeWithinMs = 1_000 } = options;
	const scheme = new URL(url).protocol;
	if (scheme !== "ws:" && scheme !== "wss:")
		throw new SyntaxError(`Otto's URL must be ws: or wss:, not ${scheme} (${displayUrl(url)})`);
	// A token in the clear (allowed only to a loopback address) goes straight there on a fresh agent, never through a
	// proxy Node's global agent may take from the environment, as `otto link` does (`link.ts`).
	const direct = scheme === "ws:" && Object.keys(headers).length > 0;
	const socket = new WebSocket(url, { headers, ...(direct ? { agent: new Agent() } : {}) });
	let heard = Date.now();
	const alive = () => {
		heard = Date.now();
	};
	socket.on("open", alive);
	socket.on("pong", alive);
	socket.addEventListener("message", alive);
	socket.on("error", () => {}); // a failed dial closes too: `close` follows
	const watchdog = setInterval(
		() => {
			if (Date.now() - heard >= deadAfterMs) return socket.terminate();
			if (socket.readyState === 1) socket.ping();
		},
		Math.min(pingEveryMs, deadAfterMs / 2),
	);
	let destroy: ReturnType<typeof setTimeout> | undefined;
	const closed = new Promise<void>((resolve) =>
		socket.once("close", () => {
			clearInterval(watchdog);
			clearTimeout(destroy);
			resolve();
		}),
	);
	return {
		link: webSocketLink(socket as unknown as WebSocketLike),
		closed,
		close: () => {
			socket.close(1000, "the TUI closed");
			destroy ??= setTimeout(() => socket.terminate(), closeWithinMs);
		},
	};
}
