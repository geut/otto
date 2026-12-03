// PROTOTYPE, throwaway. The spike's runner: starts `wrangler dev` (Otto's Durable Object, fresh state under
// .scratch/wrangler-state) and the bridge (bridge/main.ts), then drives steps 1 to 6 and prints the state after each.
//   npm run spike                   SKIP_IDLE=1 npm run spike skips the hibernation idle tests (about a minute)

import { type ChildProcess, spawn } from "node:child_process";
import { openSync, readFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHost, type Host, memoryLinkPair, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { WebSocket as NodeWs } from "ws";
import { BridgeServer, Conversation, Otto, OttoView, type P } from "./src/contracts.ts";

const DO = "http://127.0.0.1:8795";
const DO_WS = "ws://127.0.0.1:8795/do/link";
const BRIDGE = "http://127.0.0.1:8796";
const started = Date.now();
const t = () => new Date().toISOString().slice(11, 23);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (who: string, ...line: unknown[]) => console.log(`${t()} [${who}]`, ...line);
const header = (title: string) => console.log(`\n======== ${title}`);
const errorText = (error: unknown) => {
	const e = error as { code?: string; reason?: string; message?: string };
	return `${e.code ?? "error"}${e.reason ? `/${e.reason}` : ""}: ${e.message}`;
};

// ---------------------------------------------------------------- processes

const children: ChildProcess[] = [];
function stopAll(): void {
	// Only what this runner started, by process group.
	for (const child of children) {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
		} catch {}
	}
}
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));

async function startWrangler(): Promise<void> {
	if (await fetch(`${DO}/do/state`).then(() => true, () => false)) {
		throw new Error("something already serves :8795 (a `npm run dev`?): stop it first, the runner starts its own");
	}
	rmSync(".scratch/wrangler-state", { recursive: true, force: true });
	const log = openSync(".scratch/wrangler.log", "w");
	const child = spawn(
		"npx",
		["wrangler", "dev", "--port", "8795", "--inspector-port", "9295", "--persist-to", ".scratch/wrangler-state"],
		{ detached: true, stdio: ["ignore", log, log] },
	);
	children.push(child);
	for (let i = 0; i < 120; i++) {
		if (await fetch(`${DO}/do/state`).then((r) => r.ok, () => false)) return;
		await sleep(500);
	}
	throw new Error("wrangler dev did not start; see .scratch/wrangler.log");
}

type BridgeEvent = { at: string; event: string; [key: string]: unknown };
const bridgeEvents: BridgeEvent[] = [];
let bridgeProcess: ChildProcess;
let bridgeQuiet = false;
function startBridge(): void {
	bridgeProcess = spawn("node", ["bridge/main.ts"], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
	children.push(bridgeProcess);
	createInterface({ input: bridgeProcess.stdout! }).on("line", (line) => {
		if (!line.startsWith("BRIDGE ")) return;
		const event = JSON.parse(line.slice(7)) as BridgeEvent;
		bridgeEvents.push(event);
		if (!bridgeQuiet && event.event !== "state" && event.event !== "ready") {
			const { at, event: name, ...rest } = event;
			console.log(`${at} [bridge] ${name} ${JSON.stringify(rest)}`);
		}
	});
	createInterface({ input: bridgeProcess.stderr! }).on("line", (line) => {
		if (!/ExperimentalWarning|trace-warnings/.test(line)) console.log(`${t()} [bridge stderr] ${line}`);
	});
}
const bridge = (command: string) => bridgeProcess.stdin!.write(`${command}\n`);
async function bridgeWait(match: (e: BridgeEvent) => boolean, after = 0, ms = 20_000): Promise<BridgeEvent> {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		const found = bridgeEvents.slice(after).find(match);
		if (found) return found;
		await sleep(50);
	}
	throw new Error("bridge event did not come");
}
async function bridgeState(): Promise<BridgeEvent> {
	const from = bridgeEvents.length;
	bridge("state");
	return bridgeWait((e) => e.event === "state", from);
}
function printBridge(state: BridgeEvent): void {
	const { link, conversation, activity, url, tuiBase } = state as unknown as {
		link: unknown;
		conversation: { state: string; servedBy?: string; entries: string[] };
		activity: unknown;
		url: string;
		tuiBase: string;
	};
	say("bridge", `serving ${url}, TUI base ${tuiBase}; link to the DO ${JSON.stringify(link)}`);
	say("bridge", `its Conversation reference: ${conversation.state}, served by DO instance ${conversation.servedBy}`);
	for (const entry of conversation.entries.slice(-4)) say("bridge", `  ${entry}`);
	say("bridge", `host activity ${JSON.stringify(activity)}`);
}

// ---------------------------------------------------------------- the Durable Object's side

const seenEvents = new Set<string>();
type DoState = {
	instance: string;
	constructions: number;
	hibernatableSockets: string[];
	links: { name: string; role: string; mode: string; opened: string; closed?: string }[];
	activity: unknown;
	conversation: string[];
	events: string[];
};
async function doState(): Promise<DoState> {
	return (await fetch(`${DO}/do/state`)).json() as Promise<DoState>;
}
async function printDo(label = "DO"): Promise<DoState> {
	const s = await doState();
	say(label, `instance ${s.instance} (construction #${s.constructions}); hibernatable sockets [${s.hibernatableSockets.join(", ")}]`);
	const open = s.links.filter((l) => l.closed === undefined).map((l) => `${l.name}(${l.role},${l.mode})`);
	say(label, `open links seen by this instance: [${open.join(", ")}]; host activity ${JSON.stringify(s.activity)}`);
	say(label, `Conversation (${s.conversation.length} entries in the window):`);
	for (const entry of s.conversation.slice(-4)) say(label, `  ${entry}`);
	const fresh = s.events.filter((e) => !seenEvents.has(e));
	for (const e of fresh) seenEvents.add(e);
	if (fresh.length > 0) say(label, "new events in the object:");
	for (const e of fresh) say(label, `  ${e}`);
	return s;
}

// ---------------------------------------------------------------- Chord clients

/** A client host connected straight to the Durable Object over a browser-style WebSocket (Node's global one). */
async function directClient(name: string, mode: string, heartbeat?: { ping: number; close: number }) {
	const host = createHost<P>({ ...(heartbeat ? { heartbeat } : {}), onError: (e) => say(name, "onError", JSON.stringify(e)) });
	await host.load([], ctx);
	const socket = new WebSocket(`${DO_WS}?role=phone&name=${name}&mode=${mode}`);
	const counts = { sent: 0, received: 0 };
	const send = socket.send.bind(socket);
	socket.send = (data) => {
		counts.sent++;
		send(data);
	};
	socket.addEventListener("message", () => counts.received++);
	host.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, ctx);
	return { host, socket, counts };
}

/** A client host on the bridge's `/chord` endpoint with the owner token: what the TUI launcher relays for its sandbox. */
async function bridgeClient(name: string, token: string) {
	const host = createHost<P>({ onError: (e) => say(name, "onError", JSON.stringify(e)) });
	await host.load([], ctx);
	const socket = new NodeWs(`ws://127.0.0.1:8796/chord`, { headers: { authorization: `Bearer ${token}` } });
	host.connect(webSocketLink(socket), { principal: { kind: "server" } }, ctx);
	return { host, socket };
}

async function follow(who: string, ref: { state: { watch(c: typeof ctx): Promise<{ start(l: (c: { kind: string; value?: { kind: string } }) => Promise<void>): void }> } }) {
	(await ref.state.watch(ctx)).start(async (call) => {
		if (call.kind === "value") say(who, `ref.state -> ${call.value!.kind}`);
	});
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() > until) throw new Error("timed out");
		await sleep(50);
	}
}

// ================================================================ the scenario

header("Step 0: start wrangler dev (Otto's Durable Object) on :8795");
await startWrangler();
await printDo();

header("Step 1a: a Chord client holds the DO's Conversation over webSocketLink on server.accept() (as shipped)");
{
	const { host } = await directClient("client-std", "std");
	const conversation = await host.get(Conversation, {}, ctx);
	say("client-std", `held: ${conversation.state.value.kind}, served by ${conversation.servedBy.value}`);
	say("client-std", `say -> submission ${await conversation.say({ text: "hello over the standard WebSocket API" }, ctx)}`);
	await waitFor(() => conversation.entries.value.length >= 2);
	say("client-std", "entries:", conversation.entries.value.map((e) => `${e.kind}: ${e.text}`));
	await printDo();
	conversation.release();
	await host.close(ctx);
}

header("Step 1b: the same over the hibernation API (ctx.acceptWebSocket + src/hibernating-link.ts)");
{
	const { host } = await directClient("client-hib", "hib");
	const conversation = await host.get(Conversation, {}, ctx);
	say("client-hib", `held: ${conversation.state.value.kind}, served by ${conversation.servedBy.value}`);
	say("client-hib", `say -> submission ${await conversation.say({ text: "hello over a hibernatable WebSocket" }, ctx)}`);
	await waitFor(() => conversation.entries.value.length >= 4);
	say("client-hib", "entries:", conversation.entries.value.slice(-2).map((e) => `${e.kind}: ${e.text}`));
	await printDo();
	conversation.release();
	await host.close(ctx);
}

if (process.env.SKIP_IDLE !== "1") {
	header("Step 1c: does the DO hibernate while a Chord link is open?");
	say("runner", "(i) baseline: a raw hibernatable socket, no Chord, idle 15 s");
	{
		const socket = new WebSocket(`${DO_WS}?role=phone&name=raw-idle&mode=raw`);
		const replies: string[] = [];
		socket.addEventListener("message", (e) => replies.push(String(e.data)));
		await new Promise((resolve) => socket.addEventListener("open", resolve));
		socket.send("before idle");
		await waitFor(() => replies.length === 1);
		say("raw", replies[0]);
		await sleep(15_000);
		socket.send("after 15 s idle");
		await waitFor(() => replies.length === 2);
		say("raw", replies[1], "<- a new instance got it: the object hibernated with the socket open");
		socket.close();
	}
	say("runner", "(ii) a Chord link (hibernatable socket), heartbeats 10 min on both ends, holding nothing, idle 25 s");
	{
		await fetch(`${DO}/do/heartbeat?ping=600000`, { method: "POST" });
		const { host, socket, counts } = await directClient("client-idle", "hib", { ping: 600_000, close: 1_200_000 });
		await new Promise((resolve) => socket.addEventListener("open", resolve));
		await sleep(200);
		const before = (await doState()).instance;
		const frames = { ...counts };
		await sleep(25_000);
		const after = (await doState()).instance;
		say(
			"client-idle",
			`frames in the 25 s: sent ${counts.sent - frames.sent}, received ${counts.received - frames.received}; DO instance ${before} -> ${after}`,
			before === after ? "(same: it did NOT hibernate)" : "(new: it hibernated)",
		);
		await host.close(ctx);
		await sleep(15_000);
		const later = (await doState()).instance;
		say("runner", `15 s after the link closed: DO instance ${later}`, later === after ? "(same)" : "(new: it hibernated once the link was gone)");
	}
	await printDo();
}

header("Step 2: the bridge (Node) dials out to the DO and holds the Conversation over its parent link");
startBridge();
const ready = await bridgeWait((e) => e.event === "ready", 0, 60_000);
printBridge(ready);
await printDo();
const token = readFileSync(String(ready.tokenFile), "utf8").trim();

header("Step 3: the bridge serves Chord's TUI");
{
	const base = await fetch(`${BRIDGE}/_chord/tui/base`);
	say("runner", `GET /_chord/tui/base (public) -> ${base.status} ${await base.text()}`);
	const anonymous = await fetch(`${BRIDGE}/_chord/tui/start`);
	say("runner", `GET /_chord/tui/start without a token -> ${anonymous.status}`);
	const start = await fetch(`${BRIDGE}/_chord/tui/start`, { headers: { authorization: `Bearer ${token}` } });
	const tuiStart = (await start.json()) as { base: string; script: string; combined: string };
	say("runner", `GET /_chord/tui/start with the owner token -> ${start.status} ${JSON.stringify(tuiStart)}`);
	const bundle = await fetch(`${BRIDGE}${tuiStart.script}`, { headers: { authorization: `Bearer ${token}` } });
	say("runner", `GET ${tuiStart.script} -> ${bundle.status}, ${(await bundle.arrayBuffer()).byteLength} bytes of terminal base bundle`);
	const launcher = spawn("node", ["tui.ts"], { stdio: ["ignore", "pipe", "pipe"] });
	let launcherOut = "";
	launcher.stdout!.on("data", (d) => (launcherOut += d));
	launcher.stderr!.on("data", (d) => (launcherOut += d));
	const code = await new Promise((resolve) => launcher.on("exit", resolve));
	const reason = launcherOut.split("\n").find((l) => l.startsWith("Error:")) ?? launcherOut.trim().split("\n").at(-1);
	say("runner", `the real launcher here (node tui.ts, Node ${process.versions.node}) exits ${code}: ${reason?.trim()}`);
}
const tui = await bridgeClient("tui-client", token);
const view = await tui.host.get(OttoView, {}, ctx);
await follow("tui-client", view as never);
say("tui-client", `holds OttoView on the bridge: ${view.state.value.kind}; factory ${view.factory.value}, DO instance ${view.servedBy.value}`);
const entryCount = view.entries.value.length;
say("tui-client", `say -> submission ${await view.say({ text: "hello from the laptop TUI" }, ctx)}`);
await waitFor(() => view.entries.value.length >= entryCount + 2);
say("tui-client", "OttoView entries (re-exposed from the DO):", view.entries.value.slice(-2).map((e) => `${e.kind}: ${e.text}`));
(await view.entries.watch(ctx)).start(async (call) => {
	if (call.kind === "value") say("tui-client", `entries frame: ${call.value.length} entries, last "${call.value.at(-1)?.text}"`);
});
printBridge(await bridgeState());
await printDo();

header("Step 4: drop the bridge's link mid-session (ws.terminate()), with calls in flight, and reconnect");
{
	const mark = bridgeEvents.length;
	bridge("slow 4000 bridge-own");
	const viaBridge = view.slow({ ms: 4000, label: "tui-via-bridge" }, ctx).then(
		(value) => `resolved: ${value}`,
		(error) => `rejected: ${errorText(error)}`,
	);
	await sleep(500);
	say("runner", "two slow(4000) calls are running in the DO; dropping the bridge's link now");
	bridge("drop");
	await bridgeWait((e) => e.event === "link-closed", mark);
	await sleep(100);
	say("tui-client", `OttoView while the bridge has no link: ref.state ${view.state.value.kind}, ${view.entries.value.length} entries (last values kept)`);
	say("runner", "the TUI calls say() while the bridge has no link");
	const parked = view.say({ text: "typed while the bridge's link was down" }, ctx).then(
		(value) => `resolved: submission ${value}`,
		(error) => `rejected: ${errorText(error)}`,
	);
	say("tui-client", `slow via the bridge: ${await viaBridge}`);
	const own = await bridgeWait((e) => e.event === "slow-result" || e.event === "slow-rejected", mark);
	say("runner", `the bridge's own slow call: ${own.event} ${String(own.error ?? own.value)}`);
	await bridgeWait((e) => e.event === "conversation-ref" && e.state === "live", mark);
	say("tui-client", `say made while down: ${await parked}`);
	await sleep(500);
	printBridge(await bridgeState());
	say("tui-client", `OttoView: ${view.state.value.kind}, DO instance ${view.servedBy.value}, last entries:`, view.entries.value.slice(-2).map((e) => `${e.kind}: ${e.text}`));
	await printDo();
}

header("Step 5: the phone path: a browser-style client holds the DO's Conversation directly, no bridge");
{
	const { host } = await directClient("phone", "hib");
	const conversation = await host.get(Conversation, {}, ctx);
	say("phone", `held: ${conversation.state.value.kind}, served by ${conversation.servedBy.value}, ${conversation.entries.value.length} entries`);
	const before = view.entries.value.length;
	say("phone", `say -> submission ${await conversation.say({ text: "hello from the phone" }, ctx)}`);
	await waitFor(() => view.entries.value.length >= before + 2);
	say("phone", "its entries:", conversation.entries.value.slice(-2).map((e) => `${e.kind}: ${e.text}`));
	say("tui-client", "the laptop TUI's view shows the same:", view.entries.value.slice(-2).map((e) => `${e.kind}: ${e.text}`));
	await printDo();
	conversation.release();
	await host.close(ctx);
}

header("Step 6: can a TUI hold the DO's own type through the bridge (a relay to the bridge's parent)?");
{
	const mark = bridgeEvents.length;
	const direct = tui.host.hold(Conversation, {}, ctx);
	await follow("tui-client(direct)", direct as never);
	await sleep(3000);
	const drops = bridgeEvents.slice(mark).filter((e) => e.event === "link-closed").length;
	say("runner", `in 3 s the bridge's link to the DO closed ${drops} time(s); the direct reference is ${direct.state.value.kind}`);
	await printDo();
	direct.release();
	say("runner", "released the direct reference; letting the bridge settle");
	bridgeQuiet = true;
	await sleep(3000);
	bridgeQuiet = false;
	printBridge(await bridgeState());
	say("tui-client", `OttoView after: ${view.state.value.kind}`);
}

header("Step 7: the other wiring: the DO takes a bridge as its PARENT; the bridge routes `otto` there and relays");
{
	const hosts: Host<P>[] = [];
	/** A bare Chord host as a bridge (the app kit has no hook for a route of its own): a route dials the DO. */
	async function relayingBridge(name: string): Promise<Host<P>> {
		const relay = createHost<P>({
			address: BridgeServer(),
			principal: { kind: "server" },
			onError: (e) => say(name, "onError", JSON.stringify(e)),
		});
		relay.route(
			Otto,
			{
				authorize: () => true,
				resolve: async () => {
					const socket = new NodeWs(`${DO_WS}?role=parent&factory=${name}&name=${name}&mode=hib`);
					socket.on("close", (code, reason) => say(name, `its route link to the DO closed: ${code} ${reason}`));
					return { link: webSocketLink(socket), principal: { kind: "otto" } };
				},
			},
			ctx,
		);
		await relay.load([], ctx);
		// Its TUI, over a memory link here (the launcher's link would be a WebSocket to its /chord).
		const [up, down] = memoryLinkPair();
		relay.accept(up, { principal: { kind: "owner", via: `${name}-tui` } }, ctx);
		const client = createHost<P>({ onError: (e) => say(`${name}-tui`, "onError", JSON.stringify(e)) });
		await client.load([], ctx);
		client.connect(down, { principal: { kind: "server" } }, ctx);
		hosts.push(client, relay);
		return client;
	}
	const first = await relayingBridge("relay-A");
	const a = await first.get(Conversation, {}, ctx);
	say("relay-A-tui", `holds the DO's own Conversation through relay-A: ${a.state.value.kind}, DO ${a.servedBy.value}, ${a.entries.value.length} entries`);
	say("relay-A-tui", `say -> submission ${await a.say({ text: "hello through a relaying bridge" }, ctx)}`);
	await printDo();
	const second = await relayingBridge("relay-B");
	const b = second.hold(Conversation, {}, ctx);
	await follow("relay-B-tui", b as never);
	await sleep(4000);
	say("relay-B-tui", `a second relaying bridge (a second factory): ${JSON.stringify(b.state.value, (_k, v) => (v instanceof Error ? `${(v as { code?: string }).code}: ${v.message}` : v))}`);
	await printDo();
	b.release();
	a.release();
	for (const host of hosts) await host.close(ctx);
}

header("Done");
view.release();
await tui.host.close(ctx);
bridge("quit");
await bridgeWait((e) => e.event === "closed", 0, 10_000).catch(() => undefined);
say("runner", `finished in ${Math.round((Date.now() - started) / 1000)} s`);
stopAll();
process.exit(0);
