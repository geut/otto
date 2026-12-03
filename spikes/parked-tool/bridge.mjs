// PROTOTYPE, throwaway. The factory bridge's half of the parked-tool spike: dials out to the object, runs each
// request ID at most once, keeps results in a local journal, and sends a result again when the object asks again.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const url = process.env.OTTO_URL ?? "ws://localhost:8791/bridge";
const journalFile = new URL("./.bridge-journal.json", import.meta.url);
// Spike switch: close the socket once, after a command finished and before its result is sent.
let dropBeforeResult = process.env.SPIKE_DROP_BEFORE_RESULT === "1";
const journal = existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, "utf8")) : {};
const children = new Map();
let ws;

const log = (text) => console.log(`  [bridge ${new Date().toISOString().slice(11, 23)}] ${text}`);
const save = () => writeFileSync(journalFile, JSON.stringify(journal, null, 2));
const short = (id) => id.slice(0, 8);
const send = (message) => {
	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	else log(`not connected: ${message.type} for ${short(message.requestId)} stays in the journal`);
};

function connect() {
	ws = new WebSocket(url);
	ws.onopen = () => {
		log(`connected to ${url}`);
		ws.send(JSON.stringify({ type: "hello" }));
	};
	ws.onmessage = (event) => handle(JSON.parse(event.data));
	ws.onclose = (event) => {
		log(`disconnected (${event.code}); reconnecting in 1 s`);
		setTimeout(connect, 1000);
	};
	ws.onerror = () => {};
}

function handle(message) {
	const { type, requestId } = message;
	const entry = journal[requestId];
	if (type === "run") {
		if (entry?.status === "done") {
			log(`run ${short(requestId)} again: already ran (exit ${entry.exitCode}), sending the kept result, not running it twice`);
			return send({ type: "result", requestId, exitCode: entry.exitCode, output: entry.output });
		}
		if (entry?.status === "running") return log(`run ${short(requestId)} again: still running, ignored`);
		return run(requestId, message.command);
	}
	if (type === "ack") {
		log(`ack ${short(requestId)}: ${message.outcome}`);
		if (entry !== undefined) entry.acked = message.outcome;
		return save();
	}
	if (type === "cancel") {
		log(`cancel ${short(requestId)}`);
		children.get(requestId)?.kill("SIGTERM");
	}
}

function run(requestId, command) {
	log(`run ${short(requestId)}: ${JSON.stringify(command)}`);
	journal[requestId] = { status: "running", command };
	save();
	const child = spawn("bash", ["-c", command], { cwd: new URL(".", import.meta.url).pathname });
	children.set(requestId, child);
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	child.on("close", (code) => {
		children.delete(requestId);
		journal[requestId] = { status: "done", command, exitCode: code ?? -1, output: output.slice(-4000) };
		save();
		log(`finished ${short(requestId)} (exit ${code})`);
		if (dropBeforeResult) {
			dropBeforeResult = false;
			log("SPIKE: dropping the connection before sending this result");
			const dropped = ws;
			dropped.close(4001, "spike drop");
			// A close the far side never answers would leave the bridge waiting forever: reconnect anyway.
			return setTimeout(() => {
				if (dropped.readyState !== WebSocket.CLOSED && ws === dropped) {
					log("close not answered in 3 s; reconnecting anyway");
					dropped.onclose = null;
					connect();
				}
			}, 3000);
		}
		send({ type: "result", requestId, exitCode: code ?? -1, output: output.slice(-4000) });
	});
}

connect();
