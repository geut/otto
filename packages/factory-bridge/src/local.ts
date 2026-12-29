// `otto say` reaches the running `otto link` through a Unix socket in the owner's Otto home, never over the network.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { compile, int, lit, nullable, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { parseJson, SayId, SayOutcome } from "@otto/core/protocol";
import type { Factory } from "./factory.ts";
import { failureText } from "./failure.ts";
import type { EventFollower, FollowStatus } from "./follower.ts";
import { JournalError } from "./journal.ts";
import type { Link, LinkStatus } from "./link.ts";
import type { Reconciler } from "./reconcile.ts";
import { redactStrings } from "./redact.ts";

const Status = oneOf(["connecting", "online", "offline", "stopped"] as const satisfies readonly LinkStatus[]);

/** What `POST /say` streams back, one JSON object a line. */
const SayEvent = union([
	obj({ type: lit("said"), sayId: SayId, status: Status }),
	obj({ type: lit("outcome"), outcome: SayOutcome }),
]);
export type SayEvent = Static<typeof SayEvent>;
const sayEvent = compile(SayEvent);

/** What `GET /status` answers. */
const LinkReport = obj({
	status: Status,
	url: str(),
	pending: int({ minimum: 0 }),
	/** The factory the bridge reads, and the client its token reads as (`client` null when it can't tell, `problem` why). */
	factory: opt(
		obj({
			url: str(),
			client: nullable(obj({ name: str(), scope: str() })),
			problem: opt(str()),
		}),
	),
	/** The factory's event stream: whether it is followed, the last revision handled, how many judgment events wait. */
	events: opt(
		obj({
			status: oneOf([
				"stopped",
				"connecting",
				"following",
				"reconnecting",
				"no_token",
			] as const satisfies readonly FollowStatus[]),
			revision: nullable(int({ minimum: 0 })),
			waiting: int({ minimum: 0 }),
			/**
			 * The Factory views for Otto's Snapshot: when the last one was sent, and when the bridge last tried and why
			 * nothing was sent (`problem`, null when it was). Epoch milliseconds, null before any.
			 */
			view: opt(
				obj({
					sentAt: nullable(int({ minimum: 0 })),
					triedAt: nullable(int({ minimum: 0 })),
					problem: nullable(str()),
				}),
			),
		}),
	),
});
export type LinkReport = Static<typeof LinkReport>;
const linkReport = compile(LinkReport);

const SayRequest = compile(obj({ text: str({ minLength: 1 }) }));

export class LinkNotRunning extends Error {
	readonly socketPath: string;

	constructor(socketPath: string) {
		super(`otto link isn't running (no link.sock in OTTO_HOME). Start it with \`otto link\`.`);
		this.socketPath = socketPath;
	}
}

export type LocalOptions = {
	/** The factory the bridge reads, for `otto status`. */
	readonly factory?: Factory;
	/** The bridge's follower of the factory's events, for `otto status`. */
	readonly events?: EventFollower;
	/** What keeps Otto's Factory view current, for `otto status`. */
	readonly reconciler?: Reconciler;
	/** Scrubs secrets from one string value. Applied to every string sent over the socket, before serializing it. */
	readonly redact?: (text: string) => string;
	/** Where the server reports its own trouble. */
	readonly log?: (line: string) => void;
};

/** Serve `otto say` and `otto status` on `socketPath` for as long as the link runs. */
export async function serveLocal(link: Link, socketPath: string, options: LocalOptions = {}): Promise<Server> {
	const redact = options.redact ?? ((text: string) => text);
	checkSocketPath(socketPath);
	mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
	if (existsSync(socketPath)) {
		if (await answers(socketPath)) throw new Error("otto link is already running (its link.sock in OTTO_HOME answers)");
		unlinkSync(socketPath); // left by a link that crashed
	}
	const server = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/status") {
			void statusReport(link, options.factory, options.events, options.reconciler).then((report) => {
				res.writeHead(200, { "content-type": "application/json" });
				// The whole report, the factory's answers included, crosses this socket: scrub every string in it, and only
				// then serialize, so the report stays valid JSON.
				res.end(JSON.stringify(redactStrings(report, redact)));
			});
			return;
		}
		if (req.method !== "POST" || req.url !== "/say") {
			res.writeHead(404);
			return res.end();
		}
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => (body += chunk));
		req.on("end", () => {
			const request = parseJson(body, SayRequest.check);
			if (request === undefined || request.text.trim() === "") {
				res.writeHead(400, { "content-type": "text/plain" });
				return res.end("say needs some text\n");
			}
			let said: ReturnType<Link["say"]>;
			try {
				said = link.say(request.text);
			} catch (error) {
				// The line can't be kept, so it isn't said. The message names no path.
				const why = error instanceof JournalError ? error.message : "the bridge couldn't take your line";
				options.log?.(why);
				res.writeHead(503, { "content-type": "text/plain" });
				return res.end(`${redact(why)}\n`);
			}
			const { sayId, outcome, forget } = said;
			res.writeHead(200, { "content-type": "application/x-ndjson" });
			const line = (event: SayEvent) => res.write(`${JSON.stringify(redactStrings(event, redact))}\n`);
			line({ type: "said", sayId, status: link.status });
			// `otto say` gave up (Ctrl-C): stop waiting here. The say stays in the journal and Otto still answers it.
			res.on("close", forget);
			void outcome.then((result) => {
				line({ type: "outcome", outcome: result });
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

async function statusReport(
	link: Link,
	factory: Factory | undefined,
	events: EventFollower | undefined,
	reconciler: Reconciler | undefined,
): Promise<LinkReport> {
	const report: LinkReport = {
		status: link.status,
		url: link.url,
		pending: link.pending,
		...(events === undefined
			? {}
			: {
					events: {
						status: events.status,
						revision: events.revision ?? null,
						waiting: events.waiting,
						...(reconciler === undefined ? {} : { view: reconciler.report }),
					},
				}),
	};
	if (factory === undefined) return report;
	if (!factory.hasToken) {
		return { ...report, factory: { url: factory.url, client: null, problem: "no factory token configured" } };
	}
	const me = await factory.me();
	if (me.ok) return { ...report, factory: { url: factory.url, client: me.data } };
	return { ...report, factory: { url: factory.url, client: null, problem: failureText(me.failure) } };
}

/** Unix sockets take a short path: 104 bytes on macOS, 108 on Linux, the terminating NUL included. */
export function checkSocketPath(socketPath: string): void {
	if (Buffer.byteLength(socketPath) > 103) {
		throw new Error(
			`OTTO_HOME is too long: the bridge's socket path in it (OTTO_HOME/link.sock) must be at most 103 bytes, and is ${Buffer.byteLength(socketPath)}. Set OTTO_HOME to a shorter one.`,
		);
	}
}

/** Say `text` through the running link; `onEvent` gets each event, the last one the outcome. */
export function sayThroughLink({
	socketPath,
	text,
	onEvent,
}: {
	socketPath: string;
	text: string;
	onEvent: (event: SayEvent) => void;
}): Promise<SayOutcome> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path: "/say", method: "POST", headers: { "content-type": "application/json" } });
		req.on("error", (error) => reject(isNotRunning(error) ? new LinkNotRunning(socketPath) : error));
		req.on("response", (res) => {
			if (res.statusCode !== 200) {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => (text += chunk));
				res.on("end", () => reject(new Error(`otto link answered ${res.statusCode}: ${text.trim().slice(0, 200)}`)));
				return;
			}
			let buffer = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				buffer += chunk;
				for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					const event = parseJson(line, sayEvent.check);
					if (event === undefined) {
						req.destroy();
						return reject(new Error(`otto link sent something that isn't a say event: ${line.slice(0, 120)}`));
					}
					onEvent(event);
					if (event.type === "outcome") resolve(event.outcome);
				}
			});
			res.on("end", () => reject(new Error("otto link closed before Otto answered")));
		});
		req.end(JSON.stringify({ text }));
	});
}

/** The running link's status. */
export function linkStatus(socketPath: string): Promise<LinkReport> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path: "/status" }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => (body += chunk));
			res.on("end", () => {
				const report = parseJson(body, linkReport.check);
				if (report === undefined) reject(new Error(`otto link sent a status that isn't one: ${body.slice(0, 120)}`));
				else resolve(report);
			});
		});
		req.on("error", (error) => reject(isNotRunning(error) ? new LinkNotRunning(socketPath) : error));
		req.end();
	});
}

/** The socket isn't there, or nothing listens on it. */
const isNotRunning = (error: Error) => "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED");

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
