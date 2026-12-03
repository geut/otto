// PROTOTYPE, throwaway. The bridge's side of the Access spike. Probes the hostname with and without the service
// token, then opens a WebSocket with it. `--hold <minutes>` keeps it open and watches what Access and the object do.
// Everything printed is also appended to results.log.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const readEnv = (file) =>
	existsSync(file)
		? Object.fromEntries(
				readFileSync(file, "utf8")
					.split("\n")
					.map((line) => line.match(/^([A-Z_][A-Z0-9_]*)='?(.*?)'?$/))
					.filter(Boolean)
					.map(([, key, value]) => [key, value.replaceAll("'\\''", "'")]),
			)
		: {};
const env = { ...readEnv(new URL("./.env", import.meta.url).pathname), ...process.env };
const base = env.OTTO_SPIKE_URL ?? `https://${env.OTTO_SPIKE_HOST}`;
const serviceToken = { "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID ?? "", "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET ?? "" };
const holdAt = process.argv.indexOf("--hold");
const holdMinutes = holdAt > 0 ? Number(process.argv[holdAt + 1] ?? 25) : 0;
const resultsFile = new URL("./results.log", import.meta.url).pathname;

const log = (text) => {
	const line = `[${new Date().toISOString().slice(11, 19)}] ${text}`;
	console.log(line);
	appendFileSync(resultsFile, `${line}\n`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The status an upgrade gets, without the WebSocket API hiding it: 101 means through. */
function upgradeStatus(headers) {
	return new Promise((resolve) => {
		const url = new URL(`${base}/ws`);
		const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
			headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers },
		});
		request.on("upgrade", (response, socket) => {
			socket.destroy();
			resolve(`${response.statusCode}`);
		});
		request.on("response", (response) => {
			response.resume();
			const location = response.headers.location ? ` → ${response.headers.location.slice(0, 80)}…` : "";
			resolve(`${response.statusCode}${location}`);
		});
		request.on("error", (error) => resolve(`error: ${error.message}`));
		request.end();
	});
}

async function httpProbe(headers) {
	const response = await fetch(`${base}/whoami`, { headers, redirect: "manual" });
	const location = response.headers.get("location");
	const cookie = (response.headers.get("set-cookie") ?? "").includes("CF_Authorization") ? " (sets a CF_Authorization cookie)" : "";
	const body = location ? `→ ${location.slice(0, 80)}…` : (await response.text()).slice(0, 300);
	return `${response.status}${cookie} ${body}`;
}

function openSocket() {
	// Node's WebSocket (undici) accepts headers, which browsers' does not: that is how the bridge sends its token.
	return new WebSocket(`${base.replace(/^http/, "ws")}/ws`, { headers: serviceToken });
}

log(`━━ Access spike probe against ${base}`);
log(`1. GET /whoami, no credentials:           ${await httpProbe({})}`);
log(`2. GET /whoami, service token:            ${await httpProbe(serviceToken)}`);
log(`3. WebSocket upgrade, no credentials:     ${await upgradeStatus({})}`);
log(`4. WebSocket upgrade, wrong secret:       ${await upgradeStatus({ ...serviceToken, "CF-Access-Client-Secret": "wrong" })}`);
log(`5. WebSocket upgrade, service token:      ${await upgradeStatus(serviceToken)}`);

if (holdMinutes === 0) {
	const ws = openSocket();
	ws.onopen = () => ws.send("whoami");
	ws.onmessage = (event) => {
		log(`6. WebSocket session, whoami:            ${event.data}`);
		ws.close(1000, "probe done");
	};
	ws.onerror = () => log("6. WebSocket session: error (see 5 for the status)");
	ws.onclose = () => process.exit(0);
} else {
	log(`6. Holding a WebSocket for ${holdMinutes} min: ping every 30 s (answered by the runtime), whoami every 2 min`);
	const started = Date.now();
	const instances = [];
	let closes = 0;
	let firstExpiry;
	let ws;
	const minutes = () => `${((Date.now() - started) / 60000).toFixed(1)} min`;
	const connect = () => {
		ws = openSocket();
		ws.onopen = () => {
			log(`   ${minutes()}: open`);
			ws.send("whoami");
		};
		ws.onmessage = (event) => {
			if (event.data === "pong") return;
			const value = JSON.parse(event.data);
			const fresh = value.instance !== instances.at(-1);
			if (fresh) instances.push(value.instance);
			firstExpiry ??= value.identity.expiresInS;
			log(`   ${minutes()}: whoami: socket ${value.socketAgeS} s old, object instance ${value.instance}${fresh && instances.length > 1 ? " (NEW: the object started again while the socket stayed open)" : ""}, token expires in ${value.identity.expiresInS} s (at connect)`);
		};
		ws.onclose = (event) => {
			closes += 1;
			log(`   ${minutes()}: CLOSED ${event.code} ${event.reason}`);
			if (Date.now() - started < holdMinutes * 60000) setTimeout(connect, 2000);
		};
		ws.onerror = () => {};
	};
	connect();
	let tick = 0;
	while (Date.now() - started < holdMinutes * 60000) {
		await sleep(30_000);
		tick += 1;
		if (ws.readyState !== WebSocket.OPEN) continue;
		ws.send("ping");
		if (tick % 4 === 0) ws.send("whoami");
	}
	ws.send("whoami");
	await sleep(2000);
	log(`━━ Held ${holdMinutes} min: ${closes} close(s); object instances seen: ${instances.join(", ")}`);
	log(`   The Access token was valid for ${firstExpiry} s at connect: ${closes === 0 && firstExpiry < holdMinutes * 60 ? "the socket outlived it, so Access checks only at the upgrade" : "see the closes above"}.`);
	log(`   ${instances.length > 1 ? "The object hibernated or was evicted while the socket stayed open, and woke on the next message." : "The object never started again: no hibernation seen."}`);
	ws.close(1000, "hold done");
	process.exit(0);
}
