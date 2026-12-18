// A TCP proxy between the real `otto link` and workerd, for the end-to-end tests: it forwards both ways, and reads
// Otto's frames to the bridge (unmasked, as a server's are) so a test can see them and drop Otto's `judged`
// acknowledgments while it holds them, as a link that drops before an acknowledgment arrives would.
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
	stop(): Promise<void>;
};

export async function startLinkProxy(target: () => { host: string; port: number }): Promise<LinkProxy> {
	const sockets = new Set<Socket>();
	const fromOtto: string[] = [];
	const dropped: string[] = [];
	const proxy: { holdJudged: boolean } = { holdJudged: false };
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
		client.on("data", (chunk: Buffer) => {
			if (requested) return void upstream.write(chunk);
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
			upstream.write(Buffer.concat([Buffer.from(`${head}\r\n\r\n`, "latin1"), request.subarray(end + 4)]));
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
				}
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
		get holdJudged() {
			return proxy.holdJudged;
		},
		set holdJudged(value: boolean) {
			proxy.holdJudged = value;
		},
		stop: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

/** One unfragmented frame from Otto (servers never mask), or undefined until it has all come. */
function readFrame(buffer: Buffer): { opcode: number; payload: Buffer; length: number } | undefined {
	if (buffer.length < 2) return undefined;
	const opcode = (buffer[0] ?? 0) & 0x0f;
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
	if (buffer.length < offset + length) return undefined;
	return { opcode, payload: buffer.subarray(offset, offset + length), length: offset + length };
}
