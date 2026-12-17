// A minimal Otto endpoint for spawning the real `otto link` against: a WebSocket server on 127.0.0.1 (text frames only)
// that welcomes the bridge, answers says, and records every connection and message.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { PROTOCOL_VERSION } from "@otto/core/protocol";

export type FakeOtto = {
	readonly url: string;
	/** Every TCP connection and every upgrade request's URL and headers. */
	readonly connections: number;
	readonly upgrades: Array<{ url: string; headers: IncomingMessage["headers"] }>;
	/** Every text message received, pings left out. */
	readonly received: string[];
	/** Send a text message to every open bridge. */
	send(message: object | string): void;
	stop(): Promise<void>;
};

/**
 * `protocol`: the protocol this Otto speaks (the current one by default). As a real Otto does, it welcomes a hello at its
 * protocol and refuses any other, to play an Otto of another version.
 */
export async function startFakeOtto(options: { protocol?: number } = {}): Promise<FakeOtto> {
	const protocol = options.protocol ?? PROTOCOL_VERSION;
	const sockets = new Set<Socket>();
	const upgrades: FakeOtto["upgrades"] = [];
	const received: string[] = [];
	let connections = 0;
	const server = createServer((_req, res) => {
		res.writeHead(426);
		res.end();
	});
	server.on("connection", () => {
		connections += 1;
	});
	server.on("upgrade", (req, socket: Socket) => {
		upgrades.push({ url: req.url ?? "", headers: req.headers });
		const accept = createHash("sha1")
			.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		let buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			for (let frame = readFrame(buffer); frame !== undefined; frame = readFrame(buffer)) {
				buffer = buffer.subarray(frame.length);
				if (frame.opcode === 0x8) {
					socket.end(encodeFrame(0x8, frame.payload));
					return;
				}
				if (frame.opcode !== 0x1) continue;
				const text = frame.payload.toString("utf8");
				if (text === "ping") {
					socket.write(encodeFrame(0x1, Buffer.from("pong")));
					continue;
				}
				received.push(text);
				answer(socket, text, protocol);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `ws://127.0.0.1:${port}/bridge`,
		get connections() {
			return connections;
		},
		upgrades,
		received,
		send: (message) => {
			const text = typeof message === "string" ? message : JSON.stringify(message);
			for (const socket of sockets) socket.write(encodeFrame(0x1, Buffer.from(text)));
		},
		stop: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

/** Welcome a hello, and answer a say with `heard "<text>"`. */
function answer(socket: Socket, text: string, protocol: number): void {
	const message = JSON.parse(text) as { type: string; sayId?: string; text?: string; protocol?: number };
	const reply =
		message.type === "hello"
			? message.protocol === protocol
				? { type: "welcome", protocol }
				: { type: "refused", reason: `protocol ${message.protocol}; Otto speaks ${protocol}` }
			: message.type === "say"
				? { type: "answer", sayId: message.sayId, text: `heard "${message.text}"` }
				: undefined;
	if (reply !== undefined) socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(reply))));
}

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
	const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
	if (masked) offset += 4;
	if (buffer.length < offset + length) return undefined;
	const payload = Buffer.from(buffer.subarray(offset, offset + length));
	if (mask) for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
	return { opcode, payload, length: offset + length };
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	const header =
		length < 126
			? Buffer.from([0x80 | opcode, length])
			: length < 65_536
				? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
				: (() => {
						const h = Buffer.alloc(10);
						h[0] = 0x80 | opcode;
						h[1] = 127;
						h.writeBigUInt64BE(BigInt(length), 2);
						return h;
					})();
	return Buffer.concat([header, payload]);
}
