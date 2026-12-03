// PROTOTYPE, throwaway. The factory bridge, Node: Chord's app kit server on the laptop (it serves the TUI and its
// `/chord` links endpoint), whose host dials *out* to Otto's Durable Object and connects that WebSocket as its parent
// link. It holds the object's `Conversation` itself, and its plugin re-exposes it as `OttoView` for TUIs.
//
//   node bridge/main.ts            env: OTTO_DO (ws://127.0.0.1:8795/do/link), OTTO_LINK_MODE (hib|std), BRIDGE_PORT (8796)
//
// stdin commands (the runner drives these): state | slow <ms> <label> | drop | quit. Every report is one line
// `BRIDGE {json}` on stdout.

import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { webSocketLink } from "@earendil-works/chord";
import { startServer } from "@earendil-works/chord/app";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { WebSocket } from "ws";
import { Conversation, type P } from "../src/contracts.ts";
import * as v1 from "./app/v1.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const DO = process.env.OTTO_DO ?? "ws://127.0.0.1:8795/do/link";
const MODE = process.env.OTTO_LINK_MODE ?? "hib";
const PORT = Number(process.env.BRIDGE_PORT ?? 8796);
const FACTORY = "factory-1";
const t = () => new Date().toISOString().slice(11, 23);
const report = (event: string, data: Record<string, unknown> = {}) =>
	console.log(`BRIDGE ${JSON.stringify({ at: t(), event, ...data })}`);

const app = await startServer<P>(
	{
		name: "otto-bridge-spike",
		dataDir: resolve(here("../.scratch/bridge-data")),
		root: here("./plugins"),
		listen: { host: "127.0.0.1", port: PORT },
		api: { name: "@otto/bridge", versions: ["v1"], modules: { "@otto/bridge/v1": v1 } },
		kinds: { server: { platform: "node" }, tui: { platform: "node" } },
		principal: { server: { kind: "server" }, owner: { kind: "owner", via: "bridge-tui" } },
		tui: { entry: here("./tui/main.ts") },
		onError: (error) => report("app-error", { kind: error.kind, error: String((error as { error?: unknown }).error) }),
	},
	context,
);
const url = new URL(app.ownerLink()).origin;

// The bridge's own reference, made before any link: `loading` until the parent link binds it.
const conversation = app.host.hold(Conversation, {}, context);
(await conversation.state.watch(context)).start(async (call) => {
	if (call.kind === "value") report("conversation-ref", { state: call.value.kind });
});
// A member's watch resolves only once the reference is live: not awaited here, the link is not dialed yet.
void conversation.entries.watch(context).then((watch) =>
	watch.start(async (call) => {
		if (call.kind === "value") report("conversation-entries", { count: call.value.length, last: call.value.at(-1)?.text });
	}),
);

// The link: dialed out, connected as the host's parent link, dialed again 1 s after every drop. Chord re-holds every
// reference of the parent path on the next link (chord src/host/README.md, `host.connect`); dialing again is the app's.
let socket: WebSocket | undefined;
let generation = 0;
let stopping = false;
function dial(): void {
	generation++;
	const name = `${FACTORY}-g${generation}`;
	const ws = new WebSocket(`${DO}?role=bridge&factory=${FACTORY}&name=${name}&mode=${MODE}`);
	socket = ws;
	try {
		app.host.connect(webSocketLink(ws), { principal: { kind: "otto" } }, context);
	} catch (error) {
		report("connect-refused", { name, error: (error as Error).message });
		ws.terminate();
		setTimeout(dial, 500);
		return;
	}
	report("dialing", { name, mode: MODE });
	ws.on("open", () => report("link-open", { name }));
	ws.on("error", (error) => report("link-error", { name, error: error.message }));
	ws.on("close", (code, reason) => {
		report("link-closed", { name, code, reason: reason.toString() });
		if (!stopping) setTimeout(dial, 1000);
	});
}
dial();

function state() {
	return {
		url,
		tokenFile: app.ownerTokenFile,
		tuiBase: app.tui?.base,
		link: { generation, readyState: socket?.readyState },
		conversation: {
			state: conversation.state.value.kind,
			servedBy: conversation.state.value.kind === "live" ? conversation.servedBy.value : undefined,
			entries: conversation.state.value.kind === "live" ? conversation.entries.value.map((e) => `${e.kind}: ${e.text}`) : [],
		},
		activity: app.host.activity.value,
	};
}

await app.basesBuilt;
report("ready", state());

createInterface({ input: process.stdin }).on("line", async (line) => {
	const [command, ...args] = line.trim().split(/\s+/);
	if (command === "state") report("state", state());
	else if (command === "drop") {
		report("dropping", { generation });
		socket?.terminate(); // as a network loss: no close handshake
	} else if (command === "slow") {
		const [ms = "4000", label = "bridge-own"] = args;
		report("slow-call", { label, ms: Number(ms) });
		conversation.slow({ ms: Number(ms), label }, context).then(
			(value) => report("slow-result", { label, value }),
			(error: Error) => report("slow-rejected", { label, error: `${(error as { code?: string }).code}: ${error.message}` }),
		);
	} else if (command === "quit") {
		stopping = true;
		conversation.release();
		socket?.close();
		await app.close(context);
		report("closed");
		process.exit(0);
	}
});
