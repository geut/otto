// PROTOTYPE, throwaway. Runs the remote-env spike's scenarios against a local `wrangler dev` and prints the object's
// state after each step. `npm run spike`.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";

const PORT = 8797;
const BASE = `http://localhost:${PORT}`;
const here = new URL(".", import.meta.url).pathname;
const project = `${here}.scratch/project`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let wrangler;
let bridge;

const title = (text) => console.log(`\n━━━ ${text} ${"━".repeat(Math.max(0, 74 - text.length))}`);
const say = (text) => console.log(`▸ ${text}`);

async function startWrangler() {
	wrangler = spawn(
		`${here}node_modules/.bin/wrangler`,
		["dev", "--port", String(PORT), "--inspector-port", "9297", "--persist-to", ".wrangler/spike-state", "--show-interactive-dev-session=false"],
		{ cwd: here, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
	);
	let out = "";
	wrangler.stdout.on("data", (chunk) => (out += chunk));
	wrangler.stderr.on("data", (chunk) => (out += chunk));
	for (let i = 0; i < 120 && !out.includes("Ready on"); i++) await sleep(500);
	if (!out.includes("Ready on")) throw new Error(`wrangler did not start:\n${out}`);
	say(`wrangler dev (workerd) up on ${BASE}`);
}

/** Kills a process group, or with `{ alone: true }` only the process, so its children see their pipes close. */
function kill(proc, label, { alone = false } = {}) {
	if (proc === undefined || proc.exitCode !== null) return;
	try {
		process.kill(alone ? proc.pid : -proc.pid, "SIGKILL");
	} catch {}
	say(`${label} killed`);
}

async function startBridge() {
	bridge = spawn("node", ["bridge.mjs"], { cwd: here, detached: true, stdio: ["ignore", "inherit", "inherit"] });
	await sleep(1000);
}

const getState = async () => (await fetch(`${BASE}/state`)).json();
async function state(label) {
	const value = await getState();
	console.log(`  ┌ state: ${label}`);
	console.log(`  │ instance ${value.instance}   bridge sockets ${value.bridgeSockets}   env connection ${value.envConnection} ${JSON.stringify(value.envSessions)}   wake ${JSON.stringify(value.harnessWake)}`);
	if (value.toolSlots.length > 0) console.log(`  │ tool slots: ${JSON.stringify(value.toolSlots)}`);
	for (const line of value.log) console.log(`  │   ${line}`);
	console.log("  └");
	return value;
}

async function ask(tool, args) {
	const { submissionId } = await (await fetch(`${BASE}/ask`, { method: "POST", body: JSON.stringify({ tool, args }) })).json();
	say(`owner asks for ${tool} ${JSON.stringify(args)} → submission ${submissionId}`);
	return submissionId;
}

async function answer(id, timeoutMs = 20_000) {
	const value = await (await fetch(`${BASE}/answer?id=${id}&timeoutMs=${timeoutMs}`)).json();
	say(`answer to ${id}: ${JSON.stringify(value)}`);
	return value;
}

const marks = (tag) => (existsSync(`${project}/runs.log`) ? readFileSync(`${project}/runs.log`, "utf8").split("\n").filter((line) => line.split(" ")[0] === tag) : []);

try {
	rmSync(`${here}.wrangler`, { recursive: true, force: true });
	rmSync(`${here}.scratch`, { recursive: true, force: true });
	await startWrangler();
	await startBridge();

	title("A. The coding tools run on the laptop: bash, write, edit, read");
	for (const [tool, args] of [
		["bash", { command: "uname -sm; pwd" }],
		["write", { path: "notes.md", content: "hello from Otto\n" }],
		["edit", { path: "notes.md", edits: [{ oldText: "hello", newText: "hi" }] }],
		["read", { path: "notes.md" }],
	]) await answer(await ask(tool, args));
	say(`on the laptop, notes.md holds: ${JSON.stringify(readFileSync(`${project}/notes.md`, "utf8"))}`);
	await sleep(2500);
	await state("after A (2.5 s idle)");

	title("B. Output streams while the command runs");
	let id = await ask("bash", { command: "for i in 1 2 3 4; do echo tick $i; sleep 1; done" });
	for (let i = 0; i < 5; i++) {
		await sleep(800);
		const slot = (await getState()).toolSlots[0];
		const bytesIn = (await getState()).daemonBytesIn.at(-1);
		say(`polled tool slot: ${slot === undefined ? "none (the call finished)" : `${slot.status} ${JSON.stringify(slot.output)}`}   last daemon bytes in at ${bytesIn}`);
	}
	await answer(id);

	title("C. Idle: the env connection closes and the object hibernates; kept open, it cannot");
	await sleep(2500);
	const before = await state("2.5 s after B: the connection is closed");
	say("touching nothing for 20 s…");
	await sleep(20_000);
	let after = await getState();
	say(`instance ${before.instance} → ${after.instance}: ${before.instance === after.instance ? "SAME (it stayed awake)" : "NEW (it hibernated)"}`);
	await fetch(`${BASE}/keep-env-open?on=1`);
	await answer(await ask("bash", { command: "echo warm" }));
	await sleep(2500);
	const kept = await state("keep-open on, 2.5 s after a call: the connection stays open");
	say("touching nothing for 20 s…");
	await sleep(20_000);
	after = await getState();
	say(`instance ${kept.instance} → ${after.instance}: ${kept.instance === after.instance ? "SAME (an open pi-env connection kept it awake)" : "NEW (it hibernated anyway)"}`);
	await fetch(`${BASE}/keep-env-open?on=0`);

	title("D. The bridge crashes mid-command (SIGKILL; its daemon lives on and sees stdin close)");
	id = await ask("bash", { command: "echo D start >> runs.log; sleep 5; echo D end >> runs.log; echo finished" });
	await sleep(2000);
	kill(bridge, "bridge process alone (2 s into a 5 s command)", { alone: true });
	await answer(id);
	await sleep(5000);
	say(`runs.log on the laptop: ${JSON.stringify(marks("D"))} (no "D end" means the command was killed)`);
	await state("after D");
	await startBridge();

	title("D2. The link drops mid-command, the bridge keeps running and reconnects");
	id = await ask("bash", { command: "echo D2 start >> runs.log; sleep 5; echo D2 end >> runs.log; echo finished" });
	await sleep(2000);
	await fetch(`${BASE}/drop-bridge`);
	say("dropped the bridge's socket from the object's side");
	await answer(id);
	await sleep(5000);
	say(`runs.log on the laptop: ${JSON.stringify(marks("D2"))}`);
	await state("after D2 (the bridge has reconnected)");

	title("D3. The bridge and its daemon both die hard (SIGKILL to the process group)");
	id = await ask("bash", { command: "echo D3 start >> runs.log; sleep 5; echo D3 end >> runs.log; echo finished" });
	await sleep(2000);
	kill(bridge, "bridge and daemon (2 s into a 5 s command)");
	await answer(id);
	await sleep(5000);
	say(`runs.log on the laptop: ${JSON.stringify(marks("D3"))} ("D3 end" means the command outlived its daemon)`);
	await startBridge();

	title("E. The object is evicted (workerd killed) mid-command");
	id = await ask("bash", { command: "echo E start >> runs.log; sleep 5; echo E end >> runs.log; echo finished" });
	await sleep(2000);
	kill(wrangler, "workerd (2 s into a 5 s command)");
	await sleep(1000);
	await startWrangler();
	await answer(id);
	await sleep(5000);
	say(`runs.log on the laptop: ${JSON.stringify(marks("E"))}`);
	await state("after E");

	title("F. No bridge connected when the tool is called");
	kill(bridge, "bridge");
	await sleep(1500);
	await answer(await ask("bash", { command: "echo F" }));
	await state("after F");
} finally {
	kill(bridge, "bridge");
	kill(wrangler, "wrangler");
}
