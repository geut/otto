// PROTOTYPE, throwaway. Runs the parked-tool spike's scenarios against a local `wrangler dev` and prints the object's
// state after each step. `npm run spike`.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";

const PORT = 8791;
const BASE = `http://localhost:${PORT}`;
const DEADLINE_MS = 8000;
const here = new URL(".", import.meta.url).pathname;
const runsFile = `${here}.wrangler/spike-runs.log`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let wrangler;
let bridge;

const title = (text) => console.log(`\n━━━ ${text} ${"━".repeat(Math.max(0, 70 - text.length))}`);
const say = (text) => console.log(`▸ ${text}`);

async function startWrangler() {
	wrangler = spawn(
		`${here}node_modules/.bin/wrangler`,
		["dev", "--port", String(PORT), "--inspector-port", "9291", "--persist-to", ".wrangler/spike-state", "--var", `DEADLINE_MS:${DEADLINE_MS}`, "--show-interactive-dev-session=false"],
		{ cwd: here, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
	);
	let out = "";
	wrangler.stdout.on("data", (chunk) => (out += chunk));
	wrangler.stderr.on("data", (chunk) => (out += chunk));
	for (let i = 0; i < 120 && !out.includes("Ready on"); i++) await sleep(500);
	if (!out.includes("Ready on")) throw new Error(`wrangler did not start:\n${out}`);
	say(`wrangler dev (workerd) up on ${BASE}, pid ${wrangler.pid}`);
}

function kill(proc, label) {
	if (proc === undefined || proc.exitCode !== null) return;
	try {
		process.kill(-proc.pid, "SIGKILL");
	} catch {}
	say(`${label} killed`);
}

async function startBridge(env = {}) {
	bridge = spawn("node", ["bridge.mjs"], {
		cwd: here,
		detached: true,
		stdio: ["ignore", "inherit", "inherit"],
		env: { ...process.env, OTTO_URL: `ws://localhost:${PORT}/bridge`, ...env },
	});
	await sleep(800);
}

async function state(label) {
	const value = await (await fetch(`${BASE}/state`)).json();
	console.log(`  ┌ state: ${label}`);
	console.log(`  │ bridge sockets: ${value.bridgeSockets}   harness wake: ${JSON.stringify(value.harnessWake)}   alarm in: ${value.alarmInMs === null ? "none" : `${Math.round(value.alarmInMs / 100) / 10} s`}`);
	console.log(`  │ tool slots: ${JSON.stringify(value.toolSlots.map(({ name, status }) => ({ name, status })))}`);
	console.log(`  │ pending bridge requests: ${JSON.stringify(value.pendingBridgeRequests.map((row) => ({ id: row.request_id.slice(0, 8), sends: row.sends })))}`);
	for (const line of value.log) console.log(`  │   ${line}`);
	console.log("  └");
	return value;
}

async function ask(text) {
	const { submissionId } = await (await fetch(`${BASE}/ask`, { method: "POST", body: JSON.stringify({ text }) })).json();
	say(`owner asks ${JSON.stringify(text)} → submission ${submissionId}`);
	return submissionId;
}

async function answer(id, timeoutMs = 20_000) {
	const value = await (await fetch(`${BASE}/answer?id=${id}&timeoutMs=${timeoutMs}`)).json();
	say(`answer to ${id}: ${JSON.stringify(value)}`);
	return value;
}

const runs = (tag) => (existsSync(runsFile) ? readFileSync(runsFile, "utf8").split("\n").filter((line) => line.startsWith(tag)).length : 0);

async function waitParked() {
	for (let i = 0; i < 40; i++) {
		const value = await (await fetch(`${BASE}/state`)).json();
		if (value.toolSlots.some((slot) => slot.status === "sleeping")) return;
		await sleep(250);
	}
	throw new Error("the tool never parked");
}

try {
	rmSync(`${here}.wrangler`, { recursive: true, force: true });
	rmSync(`${here}.bridge-journal.json`, { force: true });
	await startWrangler();

	title("A. Bridge connected: one round trip");
	await startBridge();
	let id = await ask("uname -s; echo hello from the laptop");
	await answer(id);
	await state("after A");

	title("B. Bridge offline when the tool is called; it connects later");
	kill(bridge, "bridge");
	await sleep(500);
	id = await ask("echo B ran >> .wrangler/spike-runs.log; echo ran after the bridge came back");
	await waitParked();
	await state("parked, nobody to send to");
	say("starting the bridge 2 s later…");
	await sleep(2000);
	await startBridge();
	await answer(id);
	await state("after B");

	title("C. The link drops after the command ran, before its result was sent");
	kill(bridge, "bridge");
	await startBridge({ SPIKE_DROP_BEFORE_RESULT: "1" });
	id = await ask("echo C ran >> .wrangler/spike-runs.log; sleep 1; echo finished");
	await answer(id);
	say(`the command ran ${runs("C ran")} time(s) on the laptop`);
	await state("after C");

	title("D. The object is evicted (workerd killed) while the tool is parked");
	kill(bridge, "bridge");
	await sleep(500);
	id = await ask("echo D ran >> .wrangler/spike-runs.log; echo survived a restart of the object");
	await waitParked();
	await state("parked before the restart");
	kill(wrangler, "workerd (the object's process)");
	await sleep(1000);
	await startWrangler();
	await state("after the restart, before the bridge returns");
	await startBridge();
	await answer(id);
	say(`the command ran ${runs("D ran")} time(s) on the laptop`);
	await state("after D");

	title(`E. The bridge never returns: the deadline (${DEADLINE_MS / 1000} s) passes`);
	kill(bridge, "bridge");
	await sleep(500);
	id = await ask("echo E ran >> .wrangler/spike-runs.log");
	await waitParked();
	await state("parked, deadline armed");
	await answer(id, DEADLINE_MS + 15_000);
	await state("after the deadline");
	await startBridge();
	await sleep(1000);
	say(`the command ran ${runs("E ran")} time(s) on the laptop (the bridge connected after the deadline)`);
	await state("after the late bridge");

	title("F. The object hibernates while the tool is parked; the bridge's result wakes it");
	id = await ask("[deadline 60s] sleep 25; echo the result woke a hibernated object");
	say("touching nothing on the object for 30 s, so it can hibernate (an open request would keep it awake)…");
	await sleep(30_000);
	await answer(id);
	await state("after F (look for 'object started' between the park and the result)");
} finally {
	kill(bridge, "bridge");
	kill(wrangler, "wrangler");
}
