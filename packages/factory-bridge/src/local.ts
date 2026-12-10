// `otto say` reaches the running `otto link` through a Unix socket in the owner's Otto home, never over the network.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import type { Link, LinkStatus, SayOutcome } from "./link.ts";

/** What `POST /say` streams back, one JSON object a line. */
export type SayEvent =
	| { readonly type: "said"; readonly sayId: string; readonly status: LinkStatus }
	| ({ readonly type: "outcome" } & SayOutcome);

export class LinkNotRunning extends Error {
	constructor(socketPath: string) {
		super(`otto link isn't running (no socket at ${socketPath}). Start it with \`otto link\`.`);
	}
}

/** Serve `otto say` and `otto status` on `socketPath` for as long as the link runs. */
export async function serveLocal(link: Link, socketPath: string): Promise<Server> {
	checkSocketPath(socketPath);
	mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
	if (existsSync(socketPath)) {
		if (await answers(socketPath)) throw new Error(`otto link is already running (${socketPath})`);
		unlinkSync(socketPath); // left by a link that crashed
	}
	const server = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/status") {
			res.writeHead(200, { "content-type": "application/json" });
			return res.end(JSON.stringify({ status: link.status, url: link.url, pending: link.pending }));
		}
		if (req.method !== "POST" || req.url !== "/say") {
			res.writeHead(404);
			return res.end();
		}
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => (body += chunk));
		req.on("end", () => {
			let text: unknown;
			try {
				text = (JSON.parse(body) as { text?: unknown }).text;
			} catch {}
			if (typeof text !== "string" || text.trim() === "") {
				res.writeHead(400, { "content-type": "text/plain" });
				return res.end("say needs some text\n");
			}
			const { sayId, outcome, forget } = link.say(text);
			res.writeHead(200, { "content-type": "application/x-ndjson" });
			const line = (event: SayEvent) => res.write(`${JSON.stringify(event)}\n`);
			line({ type: "said", sayId, status: link.status });
			// `otto say` gave up (Ctrl-C): stop waiting here. The say stays in the journal and Otto still answers it.
			res.on("close", forget);
			void outcome.then((result) => {
				line({ type: "outcome", ...result });
				res.end();
			});
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	chmodSync(socketPath, 0o600);
	return server;
}

/** Unix sockets take a short path: 104 bytes on macOS, 108 on Linux, the terminating NUL included. */
export function checkSocketPath(socketPath: string): void {
	if (Buffer.byteLength(socketPath) > 103) {
		throw new Error(
			`The bridge's socket path is too long for a Unix socket (${socketPath}). Set OTTO_HOME to a shorter one.`,
		);
	}
}

/** Say `text` through the running link; `onEvent` gets each event, the last one the outcome. */
export function sayThroughLink(
	socketPath: string,
	text: string,
	onEvent: (event: SayEvent) => void,
): Promise<SayOutcome> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path: "/say", method: "POST", headers: { "content-type": "application/json" } });
		req.on("error", (error: NodeJS.ErrnoException) =>
			reject(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new LinkNotRunning(socketPath) : error),
		);
		req.on("response", (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				return reject(new Error(`otto link answered ${res.statusCode}`));
			}
			let buffer = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				buffer += chunk;
				for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
					const event = JSON.parse(buffer.slice(0, newline)) as SayEvent;
					buffer = buffer.slice(newline + 1);
					onEvent(event);
					if (event.type === "outcome") {
						const { type: _, ...outcome } = event;
						resolve(outcome as SayOutcome);
					}
				}
			});
			res.on("end", () => reject(new Error("otto link closed before Otto answered")));
		});
		req.end(JSON.stringify({ text }));
	});
}

/** The running link's status. */
export function linkStatus(socketPath: string): Promise<{ status: LinkStatus; url: string; pending: number }> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path: "/status" }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => (body += chunk));
			res.on("end", () => resolve(JSON.parse(body)));
		});
		req.on("error", (error: NodeJS.ErrnoException) =>
			reject(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new LinkNotRunning(socketPath) : error),
		);
		req.end();
	});
}

function answers(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(socketPath);
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}
