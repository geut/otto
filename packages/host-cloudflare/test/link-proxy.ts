// A TCP proxy between the real `otto link` and workerd, for the end-to-end tests: it forwards both ways, and reads
// Otto's frames to the bridge (unmasked, as a server's are) so a test can see them and drop Otto's `judged`
// acknowledgments while it holds them, as a link that drops before an acknowledgment arrives would. It reads the
// bridge's frames too (unmasking them), so a test can withhold the bridge's `result` frames, or cut the link right
// after one, as a link that drops after a command ran and before its result reached Otto would.
import { createConnection, createServer, type Socket } from "node:net";

export type LinkProxy = {
	/** `ws://` URL of the proxy's `/bridge`. */
	readonly url: string;
	/** Every text message Otto sent the bridge, dropped ones included. */
	readonly fromOtto: string[];
	/** The acknowledgments dropped. */
	readonly dropped: string[];
	/** While true, Otto's `judged` messages never reach the bridge. */
	holdJudged: boolean;
	/** Every text message the bridge sent Otto, withheld ones included. */
	readonly fromBridge: string[];
	/**
	 * The payload of every other data frame, by who sent it: binary ones (a laptop session's), and the rest of a
	 * fragmented message.
	 */
	readonly binary: { readonly fromOtto: Buffer[]; readonly fromBridge: Buffer[] };
	/** The bridge's `result` messages withheld (by `holdResults` or `cutOnResult`). */
	readonly withheld: string[];
	/** While true, the bridge's `result` messages never reach Otto; the link stays up. */
	holdResults: boolean;
	/**
	 * When true, the next `result` message from the bridge never reaches Otto, and the link is cut right then (both
	 * sides see the TCP connection drop). It turns false again once it has cut a link.
	 */
	cutOnResult: boolean;
	/** Drop every open link now: both sides see the TCP connection go. The next one goes through. */
	cut(): void;
	stop(): Promise<void>;
};

export async function startLinkProxy(target: () => { host: string; port: number }): Promise<LinkProxy> {
	const sockets = new Set<Socket>();
	const fromOtto: string[] = [];
	const dropped: string[] = [];
	const fromBridge: string[] = [];
	const withheld: string[] = [];
	const binary: LinkProxy["binary"] = { fromOtto: [], fromBridge: [] };
	const proxy = { holdJudged: false, holdResults: false, cutOnResult: false };
	const server = createServer((client) => {
		const { host, port } = target();
		const upstream = createConnection({ host, port });
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => {
				client.destroy();
				upstream.destroy();
			});
		}
		// The bridge's upgrade request without its extensions, so Otto's frames come uncompressed and can be read.
		let requested = false;
		let request = Buffer.alloc(0);
		// The bridge's side, after its upgrade request: frame by frame, masked as a client's are.
		const fromClient = (chunk: Buffer) => {
			request = Buffer.concat([request, chunk]);
			for (let frame = readFrame(request); frame !== undefined; frame = readFrame(request)) {
				const bytes = request.subarray(0, frame.length);
				request = request.subarray(frame.length);
				if (frame.opcode === 0x1) {
					const text = frame.payload.toString("utf8");
					fromBridge.push(text);
					if (text.includes('"type":"result"') && (proxy.holdResults || proxy.cutOnResult)) {
						withheld.push(text);
						if (proxy.cutOnResult) {
							proxy.cutOnResult = false;
							client.destroy();
							upstream.destroy();
							return;
						}
						continue;
					}
				} else if (frame.opcode < 0x8) binary.fromBridge.push(frame.payload);
				upstream.write(bytes);
			}
		};
		client.on("data", (chunk: Buffer) => {
			if (requested) return fromClient(chunk);
			request = Buffer.concat([request, chunk]);
			const end = request.indexOf("\r\n\r\n");
			if (end < 0) return;
			requested = true;
			const head = request
				.subarray(0, end)
				.toString("latin1")
				.split("\r\n")
				.filter((line) => !/^sec-websocket-extensions:/i.test(line))
				.join("\r\n");
			upstream.write(Buffer.from(`${head}\r\n\r\n`, "latin1"));
			const rest = request.subarray(end + 4);
			request = Buffer.alloc(0);
			fromClient(rest);
		});
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
		// Otto's side: the HTTP upgrade answer as it is, then frame by frame.
		let upgraded = false;
		let buffer = Buffer.alloc(0);
		upstream.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (!upgraded) {
				const end = buffer.indexOf("\r\n\r\n");
				if (end < 0) return;
				client.write(buffer.subarray(0, end + 4));
				buffer = buffer.subarray(end + 4);
				upgraded = true;
			}
			for (let frame = readFrame(buffer); frame !== undefined; frame = readFrame(buffer)) {
				const bytes = buffer.subarray(0, frame.length);
				buffer = buffer.subarray(frame.length);
				if (frame.opcode === 0x1) {
					const text = frame.payload.toString("utf8");
					fromOtto.push(text);
					if (proxy.holdJudged && text.includes('"type":"judged"')) {
						dropped.push(text);
						continue;
					}
				} else if (frame.opcode < 0x8) binary.fromOtto.push(frame.payload);
				client.write(bytes);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `ws://127.0.0.1:${port}/bridge`,
		fromOtto,
		dropped,
		fromBridge,
		binary,
		withheld,
		get holdResults() {
			return proxy.holdResults;
		},
		set holdResults(value: boolean) {
			proxy.holdResults = value;
		},
		get cutOnResult() {
			return proxy.cutOnResult;
		},
		set cutOnResult(value: boolean) {
			proxy.cutOnResult = value;
		},
		get holdJudged() {
			return proxy.holdJudged;
		},
		set holdJudged(value: boolean) {
			proxy.holdJudged = value;
		},
		cut: () => {
			for (const socket of sockets) socket.destroy();
		},
		stop: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

/**
 * One unfragmented frame, or undefined until it has all come. Otto's are never masked; the bridge's always are, and
 * the payload comes back unmasked (the frame's bytes are forwarded as they came).
 */
function readFrame(buffer: Buffer): { opcode: number; payload: Buffer; length: number } | undefined {
	if (buffer.length < 2) return undefined;
	const opcode = (buffer[0] ?? 0) & 0x0f;
	const masked = ((buffer[1] ?? 0) & 0x80) !== 0;
	let length = (buffer[1] ?? 0) & 0x7f;
	let offset = 2;
	if (length === 126) {
		if (buffer.length < 4) return undefined;
		length = buffer.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		if (buffer.length < 10) return undefined;
		length = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}
	const mask = masked ? 4 : 0;
	if (buffer.length < offset + mask + length) return undefined;
	const payload = Buffer.from(buffer.subarray(offset + mask, offset + mask + length));
	if (masked) for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (buffer[offset + (i % 4)] ?? 0);
	return { opcode, payload, length: offset + mask + length };
}
