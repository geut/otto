// PROTOTYPE, throwaway. The factory bridge's half of the remote-env spike: dials out to the object and, for each env
// session the object opens, starts `pi-env serve --token <token>` here and carries its stdin and stdout over the socket.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { localDaemon } from "@earendil-works/pi-env";

const url = process.env.OTTO_URL ?? "ws://localhost:8797/bridge";
const project = new URL("./.scratch/project", import.meta.url).pathname;
mkdirSync(project, { recursive: true });
const daemons = new Map();
const log = (text) => console.log(`  [bridge ${new Date().toISOString().slice(11, 23)}] ${text}`);
const short = (token) => token.slice(0, 8);
let ws;

function connect() {
	ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	ws.onopen = () => {
		log(`connected to ${url}`);
		ws.send(JSON.stringify({ type: "hello", cwd: project }));
	};
	ws.onmessage = ({ data }) => (typeof data === "string" ? control(JSON.parse(data)) : bytes(new Uint8Array(data)));
	ws.onclose = ({ code }) => {
		log(`disconnected (${code}); ending ${daemons.size} daemon session(s); reconnecting in 1 s`);
		for (const child of daemons.values()) child.stdin.end(); // the daemon then kills everything it started
		daemons.clear();
		setTimeout(connect, 1000);
	};
	ws.onerror = () => {};
}

function control(message) {
	const { type, token } = message;
	if (type === "env-open") {
		const child = spawn(localDaemon(), ["serve", "--token", token], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
		daemons.set(token, child);
		log(`env session ${short(token)}: started pi-env daemon, pid ${child.pid}`);
		const head = new TextEncoder().encode(token);
		child.stdout.on("data", (chunk) => {
			const message = new Uint8Array(head.length + chunk.length);
			message.set(head, 0);
			message.set(chunk, head.length);
			if (ws.readyState === WebSocket.OPEN) ws.send(message);
		});
		child.stderr.on("data", (chunk) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "env-log", token, text: String(chunk) })));
		child.on("exit", (code, signal) => {
			daemons.delete(token);
			log(`env session ${short(token)}: daemon exited (${signal ?? code})`);
			if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "env-end", token, reason: `daemon exited (${signal ?? code})` }));
		});
	}
	if (type === "env-close") {
		log(`env session ${short(token)}: the object closed it; ending the daemon`);
		daemons.get(token)?.stdin.end();
	}
}

function bytes(message) {
	const token = new TextDecoder().decode(message.subarray(0, 32));
	daemons.get(token)?.stdin.write(message.subarray(32));
}

connect();
