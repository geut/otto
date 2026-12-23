// A fake Web Push service on 127.0.0.1 for the e2e tests: it records every push request (path, headers, raw body) and
// answers each path with a status set for it, 201 by default, as a push service does. The test subscribes with
// `http://127.0.0.1:<port>/<path>` as the endpoint (workerd reaches it directly; the object takes a loopback `http:`
// endpoint only with OTTO_PUSH_ALLOW_LOOPBACK_HTTP=true), then decrypts the bodies with its own subscription keys
// (`decryptPush` and `verifyVapid` in `@otto/core/testing`).
import { createServer, type IncomingHttpHeaders } from "node:http";

export type PushRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly body: Uint8Array;
};

export type PushAnswer = {
	readonly status: number;
	readonly headers?: Record<string, string>;
	/** Never answer: the push service not answering (the request is still recorded). */
	readonly hang?: boolean;
};

export type FakePush = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	/** A subscription endpoint on this service. */
	endpoint(path: string): string;
	readonly requests: PushRequest[];
	/** Answer requests to `path` with `answer` from now on (each in turn, when a list; the last one repeats). */
	set(path: string, answer: PushAnswer | PushAnswer[]): void;
	stop(): Promise<void>;
};

export async function startFakePush(): Promise<FakePush> {
	const answers = new Map<string, PushAnswer[]>();
	const requests: PushRequest[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const path = request.url ?? "/";
			requests.push({
				method: request.method ?? "",
				path,
				headers: request.headers,
				body: new Uint8Array(Buffer.concat(chunks)),
			});
			const queue = answers.get(path);
			const answer = (queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0]) ?? { status: 201 };
			if (answer.hang) return;
			response.writeHead(answer.status, answer.headers);
			response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	const url = `http://127.0.0.1:${port}`;
	return {
		url,
		endpoint: (path) => `${url}/${path.replace(/^\//, "")}`,
		requests,
		set: (path, answer) => answers.set(`/${path.replace(/^\//, "")}`, Array.isArray(answer) ? [...answer] : [answer]),
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
