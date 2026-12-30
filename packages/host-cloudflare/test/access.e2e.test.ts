// End to end through Cloudflare Access, played by a local fake: `wrangler dev` runs the real Worker with the Access
// vars pointing at the fake, which serves the team's keys and forwards callers with a JWT it mints for them.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Character } from "@otto/core/character";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { Push } from "@otto/core/push";
import { testSubscriber } from "@otto/core/testing";
import { generateKeyPair } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { laptop } from "../../factory-bridge/src/daemon.ts";
import { Journal } from "../../factory-bridge/src/journal.ts";
import { Link } from "../../factory-bridge/src/link.ts";
import { startFakeAccess } from "./fake-access.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const audience = "otto-e2e-aud";
const ownerEmail = "owner@example.com";
const bridgeClientId = "otto-bridge.access";
const bridgeLogin = { common_name: bridgeClientId, type: "app", sub: "" };

type Debug = {
	instance: string;
	alarm: number | null;
	fetches: number;
	modelCalls: number;
	sockets: Array<{ tags: string[]; caller: { role: string; expiresAt: number | null } | null }>;
	/** The open sockets alone: one the object closed is listed in `sockets` until the peer answers the close. */
	openSockets: Debug["sockets"];
};

describe("Otto behind Cloudflare Access", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let access: Awaited<ReturnType<typeof startFakeAccess>>;
	let port: number;
	let env: Record<string, string>;

	/** `wrangler dev` with the test Worker; `vars` override its config's. */
	const startHost = async (name: string, vars: Record<string, string>, hostPort?: number) => {
		hostPort ??= await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		dirs.push(state);
		const host = start({
			name,
			args: [
				wranglerBin,
				"dev",
				"-c",
				config,
				"--ip",
				"127.0.0.1",
				"--port",
				String(hostPort),
				"--inspector-port",
				String(await freePort()),
				"--persist-to",
				state,
				"--show-interactive-dev-session=false",
				...Object.entries(vars).flatMap(([key, value]) => ["--var", `${key}:${value}`]),
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		return hostPort;
	};
	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	/** Straight to the Worker, skipping Access, with whatever JWT the test gives. */
	const direct = (jwt?: string, path = "/bridge") =>
		fetch(`http://127.0.0.1:${port}${path}`, { headers: jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {} });
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;

	beforeAll(async () => {
		port = await freePort();
		access = await startFakeAccess({ audience, target: port });
		const vars = {
			ACCESS_ISSUER: access.issuer,
			ACCESS_AUD: audience,
			OTTO_OWNER_EMAIL: ownerEmail,
			OTTO_BRIDGE_CLIENT_ID: bridgeClientId,
		};
		await startHost("wrangler dev", vars, port);
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		env = { OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${access.port}/bridge` };
	});
	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);
	afterAll(async () => {
		for (const child of children) child.kill();
		await access?.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("refuses a request that didn't come through Access, before it reaches Otto", async () => {
		const { fetches } = await debug();
		const response = await direct();
		expect(response.status).toBe(401);
		expect(await response.text()).toContain("Cf-Access-Jwt-Assertion");
		// An upgrade too, as a bridge would dial it: the object would take one if it got it.
		const status = await new Promise<number>((resolve, reject) => {
			const upgrade = httpRequest(`http://127.0.0.1:${port}/bridge`, {
				headers: {
					Upgrade: "websocket",
					Connection: "Upgrade",
					"Sec-WebSocket-Version": "13",
					"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				},
			});
			upgrade.on("upgrade", (res, socket) => {
				socket.destroy();
				resolve(res.statusCode ?? 0);
			});
			upgrade.on("response", (res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			});
			upgrade.on("error", reject);
			upgrade.end();
		});
		expect(status).toBe(401);
		// The object's fetch never ran for either.
		const after = await debug();
		expect(after.fetches).toBe(fetches);
		expect(after.sockets).toEqual([]);
	});

	it("refuses a JWT that isn't the team's, for this app, or current", async () => {
		const stranger = (await generateKeyPair("RS256")).privateKey;
		const tokens = [
			await access.mint(bridgeLogin, { key: stranger }),
			await access.mint(bridgeLogin, { audience: "another-app" }),
			await access.mint(bridgeLogin, { issuer: "https://other.cloudflareaccess.com" }),
			await access.mint(bridgeLogin, { exp: Math.floor(Date.now() / 1000) - 60 }),
		];
		for (const token of tokens) expect((await direct(token)).status).toBe(401);
	});

	it("refuses another service token, another person, and the owner on the bridge's route", async () => {
		expect((await direct(await access.mint({ common_name: "someone-else.access", type: "app" }))).status).toBe(403);
		expect((await direct(await access.mint({ email: "stranger@example.com" }))).status).toBe(403);
		expect((await direct(await access.mint({ email: "OWNER@example.com" }))).status).toBe(403);
	});

	it("links the bridge through Access, keeps who holds each socket and when their login ends, across hibernation", async () => {
		// Distinct, known logins: the bridge's ends in two hours, the owner's in three.
		const bridgeExp = Math.floor(Date.now() / 1000) + 7_200;
		const ownerExp = Math.floor(Date.now() / 1000) + 10_800;
		access.login = bridgeLogin;
		access.loginExp = bridgeExp;
		const bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
		expect((await otto("say", "hello")).stdout).toBe('heard "hello" (line 1)\n');
		// The bridge's one upgrade through Access so far; any reconnect later would add another.
		const upgrades = access.upgrades.length;

		// A raw owner socket, not the phone's Chord link: the test Worker's /test/owner verifies and hands the upgrade over.
		const ownerJwt = await access.mint({ email: "Owner@Example.com", type: "app", sub: "owner" }, { exp: ownerExp });
		const owner = new WebSocket(`ws://127.0.0.1:${port}/test/owner`, {
			headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
		} as unknown as string[]);
		await new Promise((resolve, reject) => {
			owner.onopen = resolve;
			owner.onerror = reject;
		});

		const expected = [
			{ tags: ["bridge"], caller: { role: "bridge", expiresAt: bridgeExp * 1000 } },
			{ tags: ["owner"], caller: { role: "owner", expiresAt: ownerExp * 1000 } },
		];
		const byTag = (sockets: Debug["sockets"]) =>
			[...sockets].sort((x, y) => (x.tags[0] ?? "").localeCompare(y.tags[0] ?? ""));
		const before = await debug();
		expect(byTag(before.sockets)).toEqual(expected);
		const linksBefore = bridge.output().split("linked to Otto").length - 1;

		await sleep(20_000);
		const after = await debug();
		// A new instance with both sockets still open: the object hibernated and woke, and kept both callers.
		expect(after.instance).not.toBe(before.instance);
		expect(byTag(after.sockets)).toEqual(expected);
		// The bridge is still linked after the owner's socket joined it.
		expect((await otto("say", "still there?")).stdout).toBe('heard "still there?" (line 2)\n');
		// On the same sockets throughout: the bridge never dialed again (no upgrade through Access, no new link), and no
		// request reached the object since the owner's socket opened.
		expect(access.upgrades.length).toBe(upgrades);
		expect(bridge.output().split("linked to Otto").length - 1).toBe(linksBefore);
		expect((await debug()).fetches).toBe(before.fetches);
		owner.close();
		bridge.kill();
	});

	const eventually = async (check: () => boolean, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!check()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await sleep(50);
		}
	};
	const inSeconds = (s: number) => Math.floor(Date.now() / 1000) + s;
	const EXPIRED_REASON = "the Access login that opened this socket has expired";
	const EXPIRED_CLOSE = `link closed (4002 ${EXPIRED_REASON})`;
	/** While held, the object's alarm does nothing when it fires, so a test sees what the other guards do alone. */
	const holdAlarm = async (hold: boolean) => {
		expect((await fetch(`http://127.0.0.1:${port}/debug/hold-alarm?hold=${hold}`)).status).toBe(204);
	};

	/**
	 * The bridge's service token (a new secret each time, as setup would mint), with the upgrades Access saw from it
	 * since. Access knows it from here on.
	 */
	const serviceToken = (name: string) => {
		const secret = `${name}-secret`;
		access.serviceToken(bridgeClientId, secret);
		const since = access.upgrades.length;
		return {
			clientId: bridgeClientId,
			headers: { "CF-Access-Client-Id": bridgeClientId, "CF-Access-Client-Secret": secret },
			upgrades: () => access.upgrades.slice(since).filter((upgrade) => upgrade.clientId === bridgeClientId),
		};
	};

	const links: Link[] = [];
	afterEach(async () => {
		for (const link of links.splice(0)) link.stop();
		await holdAlarm(false);
	});

	/**
	 * The bridge's real `Link`, in this process, presenting `headers` to Access on every connection. Otto's laptop tools
	 * work in `project`, if given.
	 */
	const startLink = async (headers: Record<string, string>, project?: string) => {
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		const events: string[] = [];
		let online = 0;
		const link = new Link({
			url: `ws://127.0.0.1:${access.port}/bridge`,
			journal: new Journal(join(home, "journal.json")),
			headers,
			...(project === undefined ? {} : { laptop: laptop({ cwd: project, log: () => {}, mask: (bytes) => bytes }) }),
			log: (line) => events.push(line),
			onStatus: (status) => {
				if (status === "online") online += 1;
				events.push(`status ${status}`);
			},
		});
		links.push(link);
		link.start();
		await eventually(() => online === 1);
		return { link, events, links: () => online };
	};

	/** A raw socket to Otto at `url`: what Otto sends on it, and how it closed. */
	const rawSocket = async (url: string, headers: Record<string, string>) => {
		const ws = new WebSocket(url, { headers } as unknown as string[]);
		const messages: Array<Record<string, unknown>> = [];
		ws.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
		const closed = new Promise<{ code: number; reason: string }>((resolve) => {
			ws.onclose = (event) => resolve({ code: event.code, reason: event.reason });
		});
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		const send = (message: object) => ws.send(JSON.stringify(message));
		return { ws, messages, closed, send };
	};
	const viaAccess = (path: string) => `ws://127.0.0.1:${access.port}${path}`;
	const envToken = (headers: Record<string, string>) => ({
		OTTO_ACCESS_CLIENT_ID: headers["CF-Access-Client-Id"] ?? "",
		OTTO_ACCESS_CLIENT_SECRET: headers["CF-Access-Client-Secret"] ?? "",
	});

	it("closes an idle socket at its login's expiry; the bridge links again with its service token", async () => {
		access.login = null; // Only a service token gets through.
		const token = serviceToken("idle");
		const exp = inSeconds(4);
		access.loginExp = exp;
		const { link, events, links } = await startLink(token.headers);
		// Nothing else is due before it: the alarm is the login's end, not the budget's next 00:00 UTC, hours away.
		expect((await debug()).alarm).toBe(exp * 1000);
		// The next login Access hands out lasts an hour.
		access.loginExp = inSeconds(3_600);

		await eventually(() => events.includes(EXPIRED_CLOSE));
		const closedAt = Date.now();
		expect(closedAt).toBeGreaterThanOrEqual(exp * 1000);
		expect(closedAt).toBeLessThan(exp * 1000 + 3_000);
		// Nothing was said either way: no say, nothing refused, nothing sent again.
		expect(events.filter((line) => !line.startsWith("status "))).toEqual([EXPIRED_CLOSE]);

		await eventually(() => links() === 2);
		// Every connection presented the token, and Access let each through with a fresh login.
		expect(token.upgrades().map((upgrade) => upgrade.status)).toEqual([101, 101]);
		expect((await debug()).sockets).toEqual([
			{ tags: ["bridge"], caller: { role: "bridge", expiresAt: access.loginExp * 1000 } },
		]);
		const { outcome } = link.say("after expiry");
		expect(await outcome).toMatchObject({ kind: "answer", text: expect.stringMatching(/^heard "after expiry"/) });
	});

	it("keeps an expired socket open until the laptop call on it ends, and carries nothing else on it", async () => {
		access.login = null;
		const token = serviceToken("laptop");
		const exp = inSeconds(4);
		access.loginExp = exp;
		const project = mkdtempSync(join(tmpdir(), "otto-project-"));
		dirs.push(project);
		const { link, events, links } = await startLink(token.headers, project);
		access.loginExp = inSeconds(3_600);
		const { outcome } = link.say("bash sleep 8; echo ran > ran; echo whole");
		await sleep(exp * 1000 + 1_500 - Date.now());
		// Its login has ended and the command still runs: the socket is open, and a line said now isn't taken on it.
		expect(events).not.toContain(EXPIRED_CLOSE);
		const { modelCalls } = await debug();
		const { outcome: later } = link.say("said past the expiry");
		await sleep(1_000);
		expect((await debug()).modelCalls).toBe(modelCalls);
		expect(existsSync(join(project, "ran"))).toBe(false);
		expect(events).not.toContain(EXPIRED_CLOSE);

		// The command reaches its end, and the socket closes with it: not a minute later, at the alarm's next check.
		await eventually(() => existsSync(join(project, "ran")));
		await eventually(() => events.includes(EXPIRED_CLOSE), 3_000);
		await eventually(() => links() === 2);
		// Both answers come on the next connection: none went out on the expired one.
		expect(await outcome).toMatchObject({ kind: "answer", text: expect.stringContaining("whole") });
		expect(await later).toMatchObject({ kind: "answer", text: expect.stringContaining("said past the expiry") });
		expect(await link.say("bash echo again").outcome).toMatchObject({ text: expect.stringContaining("again") });
	});

	it("runs a laptop call said over a live Chord link past the bridge's expiry only once the bridge logged in again", async () => {
		access.login = null;
		const token = serviceToken("laptop-chord");
		const exp = inSeconds(5);
		access.loginExp = exp;
		const project = mkdtempSync(join(tmpdir(), "otto-project-"));
		dirs.push(project);
		const { link, events, links } = await startLink(token.headers, project);
		access.loginExp = inSeconds(3_600);
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		// Its own login lasts: Otto takes what it says all along.
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
			headers: { "Cf-Access-Jwt-Assertion": await access.mint(bridgeLogin) },
		} as unknown as string[]);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		try {
			const { outcome } = link.say("bash sleep 8; echo first > first; echo whole");
			await sleep(exp * 1000 + 1_000 - Date.now());
			expect(events).not.toContain(EXPIRED_CLOSE);
			await conversation.say({ text: "bash echo second > second; echo second ran" }, BACKGROUND_CONTEXT);
			await eventually(() => existsSync(join(project, "second")));
			// The call in flight ran to its end on the old login; the one after it waited for the new one.
			expect(existsSync(join(project, "first"))).toBe(true);
			expect(events).toContain(EXPIRED_CLOSE);
			expect(links()).toBe(2);
			expect(await outcome).toMatchObject({ kind: "answer", text: expect.stringContaining("whole") });
			await eventually(() =>
				conversation.entries.value.some(({ who, text }) => who === "otto" && /second ran/.test(text)),
			);
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	});

	it("closes an expired idle socket when the Harness arms its own wake-up after the expiry passed", async () => {
		access.login = null;
		const token = serviceToken("rearm");
		access.loginExp = inSeconds(3_600);
		const { link } = await startLink(token.headers);
		// The owner's socket, idle, with a login that ends in 2 s. Its alarm fires then but is held: nothing closes it.
		await holdAlarm(true);
		const exp = inSeconds(2);
		const owner = await rawSocket(`ws://127.0.0.1:${port}/test/owner`, {
			"Cf-Access-Jwt-Assertion": await access.mint({ email: ownerEmail, type: "app", sub: "owner" }, { exp }),
		});
		await sleep(exp * 1000 + 1_500 - Date.now());
		expect(owner.ws.readyState).toBe(WebSocket.OPEN);
		// The alarm is let go, but nothing runs it; then the Harness arms its own wake-up (a say on the bridge's socket).
		// That must not drop or postpone the owner's due close to the Harness's heartbeat, a minute away.
		await holdAlarm(false);
		const saidAt = Date.now();
		expect(await link.say("wake the Harness").outcome).toMatchObject({ kind: "answer" });
		// The object let the owner's socket go right after (not a heartbeat later); Node reports the close seconds after.
		let sockets: Debug["sockets"] = [];
		while (Date.now() - saidAt < 5_000) {
			sockets = (await debug()).sockets;
			if (!sockets.some((socket) => socket.caller?.role === "owner")) break;
			await sleep(200);
		}
		expect(sockets.map((socket) => socket.caller?.role)).toEqual(["bridge"]);
		expect(await owner.closed).toMatchObject({ code: 4002, reason: EXPIRED_REASON });
		expect(owner.messages).toEqual([]);
	});

	it("closes a socket whose login ended between the Worker's check and the object taking it, with the alarm held", async () => {
		access.login = null;
		const token = serviceToken("late");
		// A healthy bridge, linked with an hour-long login.
		const incumbentExp = inSeconds(3_600);
		access.loginExp = incumbentExp;
		const { link, events, links } = await startLink(token.headers);
		await holdAlarm(true);
		const exp = inSeconds(2);
		access.loginExp = exp;
		// The Worker verifies a current login; the object takes the upgrade only after it ended.
		const late = await rawSocket(viaAccess(`/bridge?acceptAfterMs=${exp * 1000 + 500 - Date.now()}`), token.headers);
		expect(Date.now()).toBeGreaterThan(exp * 1000);
		// At once, with no alarm to do it: the late socket was closed right after the object took it, and it replaced
		// nothing: the healthy bridge's socket is the only open one. The late one may still be listed, closing, until the
		// client answers its close (Node's client reports the close only once workerd drops the connection, seconds
		// later); if so, it is that late socket, with its ended login, and nothing else.
		const incumbent = { tags: ["bridge"], caller: { role: "bridge", expiresAt: incumbentExp * 1000 } };
		const { sockets, openSockets } = await debug();
		expect(openSockets).toEqual([incumbent]);
		expect(sockets.filter((socket) => socket.caller?.expiresAt !== incumbentExp * 1000)).toEqual(
			sockets.length === 1 ? [] : [{ tags: ["bridge"], caller: { role: "bridge", expiresAt: exp * 1000 } }],
		);
		expect(sockets).toContainEqual(incumbent);
		expect(await late.closed).toMatchObject({ code: 4002, reason: EXPIRED_REASON });
		expect(late.messages).toEqual([]);
		// Once the close is through, the healthy bridge's socket is the only one listed.
		let listed = (await debug()).sockets;
		for (const deadline = Date.now() + 10_000; listed.length > 1 && Date.now() < deadline; await sleep(200)) {
			listed = (await debug()).sockets;
		}
		expect(listed).toEqual([incumbent]);
		// The healthy bridge never dropped, and is still linked.
		expect(links()).toBe(1);
		expect(events.filter((line) => line.startsWith("link closed"))).toEqual([]);
		expect(await link.say("still linked").outcome).toMatchObject({ kind: "answer" });
		expect(links()).toBe(1);
	});

	it("doesn't handle a message that arrives on an expired socket, with the alarm held", async () => {
		access.login = null;
		const token = serviceToken("receive");
		await holdAlarm(true);
		const exp = inSeconds(2);
		access.loginExp = exp;
		const expiring = await rawSocket(viaAccess("/bridge"), token.headers);
		expiring.send({ type: "hello", protocol: 7 });
		expiring.send({ type: "say", sayId: "receive-before", text: "before the login ends" });
		await eventually(() => expiring.messages.length === 2);
		const before = expiring.messages[1] as { text: string };
		const line = Number(/\(line (\d+)\)/.exec(before.text)?.[1]);
		expect(line).toBeGreaterThan(0);

		// Past the login's end, and the alarm can't close the socket: only the receive guard stands in the way.
		await sleep(exp * 1000 + 300 - Date.now());
		expect(expiring.ws.readyState).toBe(WebSocket.OPEN);
		expiring.send({ type: "say", sayId: "receive-after", text: "after the login ended" });
		expect(await expiring.closed).toMatchObject({ code: 4002, reason: EXPIRED_REASON });
		expect(expiring.messages).toHaveLength(2);

		// Otto never took that say (the send guard alone would have closed the socket too, but after hearing it): the
		// next line it hears is the one after "before the login ends".
		access.loginExp = inSeconds(3_600);
		const fresh = await rawSocket(viaAccess("/bridge"), token.headers);
		fresh.send({ type: "hello", protocol: 7 });
		fresh.send({ type: "say", sayId: "receive-next", text: "next" });
		await eventually(() => fresh.messages.length === 2);
		expect(fresh.messages[1]).toEqual({
			type: "answer",
			sayId: "receive-next",
			text: `heard "next" (line ${line + 1})`,
		});
		fresh.ws.close();
	});

	it("refuses and closes a protocol-5 bridge, and never takes the say it sends next", async () => {
		access.login = null;
		const token = serviceToken("v1");
		access.loginExp = inSeconds(3_600);
		const before = (await debug()).modelCalls;
		const old = await rawSocket(viaAccess("/bridge"), token.headers);
		old.send({ type: "hello", protocol: 5 });
		old.send({ type: "say", sayId: "v1-say", text: "from an old bridge" });
		expect(await old.closed).toMatchObject({ code: 4003, reason: "protocol mismatch" });
		expect(old.messages).toEqual([{ type: "refused", reason: "protocol 5; Otto speaks 7" }]);
		await sleep(300);
		expect((await debug()).modelCalls).toBe(before);
	});

	/** Every frame Otto sends on a socket at `url`, as text (a Chord link's binary frames too). */
	const anySocket = async (url: string, headers: Record<string, string>) => {
		const ws = new WebSocket(url, { headers } as unknown as string[]);
		ws.binaryType = "arraybuffer";
		const frames: string[] = [];
		ws.onmessage = (event) =>
			frames.push(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer));
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		return { ws, frames };
	};
	const STATUS = { tickets: [], more: false, agents: [] };

	it("sends a factory read only to the bridge's socket, never to an owner's or a Chord socket", async () => {
		access.login = null;
		const token = serviceToken("reads");
		access.loginExp = inSeconds(3_600);
		const bridge = await rawSocket(viaAccess("/bridge"), token.headers);
		bridge.send({ type: "hello", protocol: 7 });
		await eventually(() => bridge.messages.length === 1);
		const owner = await anySocket(`ws://127.0.0.1:${port}/test/owner`, {
			"Cf-Access-Jwt-Assertion": await access.mint({ email: ownerEmail, type: "app", sub: "owner" }),
		});
		const chord = await anySocket(viaAccess("/chord"), token.headers);
		const tags = (await debug()).sockets.map((socket) => socket.tags[0]).sort();
		expect(tags).toEqual(["bridge", "chord", "owner"]);

		bridge.send({ type: "say", sayId: "reads-1", text: "what's running?" });
		await eventually(() => bridge.messages.some((message) => message.type === "read"));
		const read = bridge.messages.find((message) => message.type === "read") as { requestId: string };
		expect(read).toMatchObject({ type: "read", read: "status" });
		bridge.send({ type: "read_result", requestId: read.requestId, result: { ok: true, data: STATUS } });
		await eventually(() => bridge.messages.some((message) => message.type === "answer"));
		expect(bridge.messages.find((message) => message.type === "answer")).toMatchObject({
			text: expect.stringMatching(/^factory_status answered: [\s\S]*Open tickets \(0\):/),
		});
		// One read, to the bridge alone: the owner's and the Chord socket never saw one.
		expect(bridge.messages.filter((message) => message.type === "read")).toHaveLength(1);
		for (const frames of [owner.frames, chord.frames]) {
			expect(frames.filter((frame) => frame.includes('"read"') || frame.includes(read.requestId))).toEqual([]);
		}
		owner.ws.close();
		chord.ws.close();
		bridge.ws.close();
	});

	it("sends no read to a bridge whose login expired, with the alarm held, and answers that the bridge can't be reached", async () => {
		access.login = null;
		const token = serviceToken("read-expired");
		await holdAlarm(true);
		const exp = inSeconds(2);
		access.loginExp = exp;
		const expiring = await rawSocket(viaAccess("/bridge"), token.headers);
		expiring.send({ type: "hello", protocol: 7 });
		await eventually(() => expiring.messages.length === 1);
		// Said while the login is current; the scripted model waits 4 s over a slow line, then reads, past the login's end.
		const say = { type: "say", sayId: "read-expired", text: "slow, what's running?" };
		expiring.send(say);
		// The held alarm leaves the socket open: only the read's own check keeps the read off it. The answer is not sent
		// on it either: the socket is closed instead.
		expect(await expiring.closed).toMatchObject({ code: 4002, reason: EXPIRED_REASON });
		expect(Date.now()).toBeGreaterThanOrEqual(exp * 1000);
		expect(expiring.messages).toEqual([{ type: "welcome", protocol: 7 }]);

		// The bridge links again and sends the say again: the answer is that the bridge couldn't be reached, from the
		// Snapshot an earlier read left, labelled as not live.
		access.loginExp = inSeconds(3_600);
		const fresh = await rawSocket(viaAccess("/bridge"), token.headers);
		fresh.send({ type: "hello", protocol: 7 });
		fresh.send(say);
		await eventually(() => fresh.messages.some((message) => message.type === "answer"));
		expect(fresh.messages.find((message) => message.type === "answer")).toEqual({
			type: "answer",
			sayId: "read-expired",
			text: expect.stringMatching(
				/^\[Not live: [^\n]*Snapshot [^\n]*\]\nfactory_status answered: Not live: bridge_unreachable: the factory bridge can't be reached \(no bridge is linked\), so the factory can't be read right now\. Answering from Otto's Snapshot/,
			),
		});
		expect(fresh.messages.filter((message) => message.type === "read")).toEqual([]);
		fresh.ws.close();
	});

	it("never sends an answer on an expired socket, with the alarm held; the bridge gets it after linking again", async () => {
		access.login = null;
		const token = serviceToken("send");
		await holdAlarm(true);
		const exp = inSeconds(3);
		access.loginExp = exp;
		const { link, events, links } = await startLink(token.headers);
		access.loginExp = inSeconds(3_600);
		const { instance, modelCalls } = await debug();
		// When the bridge saw the close; awaited below, so a close that never comes fails this test.
		const closed = eventually(() => events.includes(EXPIRED_CLOSE), 30_000).then(() => Date.now());
		// Said while the login is current; the scripted model takes 4 s over a slow line.
		const { outcome } = link.say("slow across the expiry");
		void outcome.then(() => events.push("answered"));
		// Otto took the say on this socket and the model started on it, all before the login ended: past the receive
		// guard.
		let started = await debug();
		while (started.modelCalls === modelCalls && Date.now() < exp * 1000) {
			await sleep(50);
			started = await debug();
		}
		const startedAt = Date.now();
		expect(started.instance).toBe(instance);
		expect(started.modelCalls).toBe(modelCalls + 1);
		expect(startedAt).toBeLessThan(exp * 1000);
		expect(events).not.toContain(EXPIRED_CLOSE);
		// The answer is ready after the login ended, on a socket the held alarm left open and the bridge sends nothing
		// more on: only the send guard can close it, and it does so when the answer is ready, not before.
		expect(await outcome).toMatchObject({
			kind: "answer",
			text: expect.stringMatching(/^heard "slow across the expiry"/),
		});
		const closedAt = await closed;
		const closeAt = events.indexOf(EXPIRED_CLOSE);
		expect(closeAt).toBeGreaterThanOrEqual(0);
		expect(closedAt).toBeGreaterThanOrEqual(exp * 1000);
		expect(closedAt - startedAt).toBeGreaterThanOrEqual(3_000);
		// Then the say was sent again and answered on the second link: none lost.
		expect(events.indexOf("sending 1 unanswered say(s) again")).toBeGreaterThan(closeAt);
		expect(events.indexOf("answered")).toBeGreaterThan(closeAt);
		expect(links()).toBe(2);
		expect(token.upgrades().map((upgrade) => upgrade.status)).toEqual([101, 101]);
	});

	it("closes a revoked token's open socket at its login's expiry, and Access refuses its reconnects", async () => {
		access.login = null;
		const token = serviceToken("revoked");
		const exp = inSeconds(3);
		access.loginExp = exp;
		const { events, links } = await startLink(token.headers);
		// The owner revokes the token: Access answers 401 from now on, but the open socket stays open.
		access.revoke(token.clientId);
		expect((await debug()).sockets).toHaveLength(1);
		await eventually(() => events.includes(EXPIRED_CLOSE));
		expect(Date.now()).toBeLessThan(exp * 1000 + 3_000);
		// The bridge tries again, and again, and Access refuses each.
		await eventually(() => token.upgrades().length >= 3);
		const statuses = token.upgrades().map((upgrade) => upgrade.status);
		expect(statuses).toEqual([101, ...statuses.slice(1).map(() => 401)]);
		expect(links()).toBe(1);
		expect((await debug()).sockets).toEqual([]);
	});

	it("serves /chord only to the bridge's service token and the owner's login", async () => {
		const chord = (jwt?: string) => direct(jwt, "/chord");
		expect((await chord()).status).toBe(401);
		// The owner's phone app links here from Otto's own page: through to the object, which wants an upgrade. Without
		// that origin, the owner's login is refused.
		const owner = await access.mint({ email: "OWNER@example.com" });
		expect((await chord(owner)).status).toBe(403);
		const fromPage = await fetch(`http://127.0.0.1:${port}/chord`, {
			headers: { "Cf-Access-Jwt-Assertion": owner, Origin: `http://127.0.0.1:${port}` },
		});
		expect(fromPage.status).toBe(426);
		expect((await chord(await access.mint({ email: "stranger@example.com" }))).status).toBe(403);
		expect((await chord(await access.mint({ common_name: "someone-else.access", type: "app" }))).status).toBe(403);
		// The bridge's token gets through to the object, which wants an upgrade.
		expect((await chord(await access.mint(bridgeLogin))).status).toBe(426);
	});

	it("lets only the owner's login, not the bridge's token, subscribe to pushes or send a test push", async () => {
		const subscriber = await testSubscriber();
		const holdPush = async (headers: Record<string, string>) => {
			const client = createHost<OttoPrincipal>({ onError: () => {} });
			await client.load([], BACKGROUND_CONTEXT);
			const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, { headers } as unknown as string[]);
			client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
			return { client, push: await client.get(Push, {}, BACKGROUND_CONTEXT) };
		};
		const bridge = await holdPush({ "Cf-Access-Jwt-Assertion": await access.mint(bridgeLogin) });
		const owner = await holdPush({
			"Cf-Access-Jwt-Assertion": await access.mint({ email: ownerEmail, type: "app", sub: "owner" }),
			Origin: `http://127.0.0.1:${port}`,
		});
		try {
			const endpoint = "https://push.example.net/owner-phone";
			// The bridge's token still holds Push and reads its key, but can't choose where pushes go, or send one.
			expect(bridge.push.publicKey.value).not.toBe("");
			await expect(
				bridge.push.subscribe({ endpoint, keys: subscriber.keys }, BACKGROUND_CONTEXT),
			).rejects.toMatchObject({ code: "forbidden" });
			await expect(bridge.push.test(BACKGROUND_CONTEXT)).rejects.toMatchObject({ code: "forbidden" });
			expect(bridge.push.subscribed.value).toBe(false);
			// The owner's login can.
			await owner.push.subscribe({ endpoint, keys: subscriber.keys }, BACKGROUND_CONTEXT);
			await eventually(() => owner.push.subscribed.value);
		} finally {
			for (const { client, push } of [bridge, owner]) {
				push.release();
				await client.close(BACKGROUND_CONTEXT);
			}
		}
	});

	it("lets only the owner's login, not the bridge's token, read and change the Character settings", async () => {
		const hold = async (headers: Record<string, string>) => {
			const client = createHost<OttoPrincipal>({ onError: () => {} });
			await client.load([], BACKGROUND_CONTEXT);
			const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, { headers } as unknown as string[]);
			client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
			return {
				client,
				character: await client.get(Character, {}, BACKGROUND_CONTEXT),
				conversation: await client.get(Conversation, {}, BACKGROUND_CONTEXT),
			};
		};
		const bridge = await hold({ "Cf-Access-Jwt-Assertion": await access.mint(bridgeLogin) });
		const owner = await hold({
			"Cf-Access-Jwt-Assertion": await access.mint({ email: ownerEmail, type: "app", sub: "owner" }),
			Origin: `http://127.0.0.1:${port}`,
		});
		const settings = async () => (await owner.character.settings({}, BACKGROUND_CONTEXT)).settings;
		const defaults = { name: "Otto", description: "", humor: 50, honesty: 50, initiative: 50 };
		try {
			await expect(bridge.character.settings({}, BACKGROUND_CONTEXT)).rejects.toMatchObject({ code: "forbidden" });
			await expect(bridge.character.update({ name: "Eve" }, BACKGROUND_CONTEXT)).rejects.toMatchObject({
				code: "forbidden",
			});
			expect(await settings()).toEqual(defaults);

			const { modelCalls } = await debug();
			const lines = owner.conversation.entries.value;
			expect(await owner.character.update({ name: "Eve", humor: 101 }, BACKGROUND_CONTEXT)).toEqual({
				result: "invalid",
				problems: [{ field: "humor", problem: "A Dial is a whole number from 0 to 100." }],
			});
			expect(await settings()).toEqual(defaults);
			const changed = { ...defaults, name: "Ada", humor: 90 };
			expect(await owner.character.update({ name: "Ada", humor: 90 }, BACKGROUND_CONTEXT)).toEqual({
				result: "saved",
				settings: changed,
			});
			// The bridge's link holds the name, and follows it.
			await eventually(() => owner.character.name.value === "Ada" && bridge.character.name.value === "Ada");
			expect((await debug()).modelCalls).toBe(modelCalls);
			expect(owner.conversation.entries.value).toEqual(lines);

			await owner.conversation.say({ text: "/character", waitForAnswer: true }, BACKGROUND_CONTEXT);
			await eventually(() =>
				owner.conversation.entries.value.some(({ text }) =>
					text.startsWith("Name: Ada\nDescription: none\nHumor: 90 (band 80–100)\n"),
				),
			);
			// `/character` changes the same settings.
			await owner.conversation.say({ text: "/character honesty 10", waitForAnswer: true }, BACKGROUND_CONTEXT);
			expect(await settings()).toEqual({ ...changed, honesty: 10 });
		} finally {
			await owner.character.update(defaults, BACKGROUND_CONTEXT);
			for (const { client, character, conversation } of [bridge, owner]) {
				character.release();
				conversation.release();
				await client.close(BACKGROUND_CONTEXT);
			}
		}
	});

	it("`otto tui` links through Access with the bridge's token; Otto closes its link at the login's end, and it links again", async () => {
		access.login = null; // Only a service token gets through.
		const token = serviceToken("tui");
		const secret = token.headers["CF-Access-Client-Secret"];
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		const exp = inSeconds(5);
		access.loginExp = exp;
		const tui = start({
			name: "otto tui --serve (Access)",
			args: [cli, "tui", "--serve"],
			env: { OTTO_HOME: home, OTTO_URL: viaAccess("/bridge"), ...envToken(token.headers) },
		});
		children.push(tui);
		const linked = () => tui.output().split("linked to Otto at").length - 1;
		await eventually(() => linked() === 1);
		access.loginExp = inSeconds(3_600);
		const chords = (sockets: Debug["sockets"]) => sockets.filter((socket) => socket.tags.includes("chord"));
		// Kept with the bridge's login, as the bridge's own socket is; the alarm comes back at its end.
		const open = await debug();
		expect(chords(open.sockets)).toEqual([{ tags: ["chord"], caller: { role: "bridge", expiresAt: exp * 1000 } }]);
		expect(open.alarm).toBeLessThanOrEqual(exp * 1000);

		// At the login's end Otto closes the link; `otto tui` dials again through Access, with the token.
		await eventually(() => linked() === 2, 30_000);
		expect(Date.now()).toBeGreaterThanOrEqual(exp * 1000);
		expect(tui.output()).toContain("Otto can't be reached");
		expect(token.upgrades().map((upgrade) => upgrade.status)).toEqual([101, 101]);
		expect(chords((await debug()).sockets)).toEqual([
			{ tags: ["chord"], caller: { role: "bridge", expiresAt: access.loginExp * 1000 } },
		]);
		expect(tui.output()).not.toContain(secret);

		const exited = new Promise<number | null>((resolve) => tui.child.once("exit", (code) => resolve(code)));
		tui.kill("SIGINT");
		expect(await exited).toBe(0);
		await sleep(1_000);
		expect(chords((await debug()).sockets)).toEqual([]);
	});

	it("`otto link` presents the service token from its credentials file on every connection, and never shows the secret", async () => {
		access.login = null; // Only a service token gets through.
		const token = serviceToken("cli");
		const secret = token.headers["CF-Access-Client-Secret"];
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		writeFileSync(
			join(home, "credentials.json"),
			JSON.stringify({ url: viaAccess("/bridge"), accessClientId: token.clientId, accessClientSecret: secret }),
			{ mode: 0o600 },
		);
		// Only the home: Otto's URL and the token both come from the file.
		const cliEnv = {
			OTTO_HOME: home,
			OTTO_URL: "",
			OTTO_ACCESS_CLIENT_ID: "",
			OTTO_ACCESS_CLIENT_SECRET: "",
			OTTO_FACTORY_URL: "",
			OTTO_FACTORY_TOKEN: "",
		};
		const exp = inSeconds(4);
		access.loginExp = exp;
		const bridge = start({ name: "otto link (credentials file)", args: [cli, "link"], env: cliEnv });
		children.push(bridge);
		await bridge.until("linked to Otto");
		access.loginExp = inSeconds(3_600);
		// Otto closes the socket at the login's end; the bridge dials again, through Access, with the token.
		await bridge.until(EXPIRED_CLOSE);
		await eventually(() => bridge.output().split("linked to Otto").length - 1 === 2);
		expect(token.upgrades().map((upgrade) => upgrade.status)).toEqual([101, 101]);
		const run = (args: string[]) =>
			promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...cliEnv } });
		const said = await run(["say", "through the token"]);
		expect(said.stdout).toMatch(/^heard "through the token"/);
		const status = await run(["status"]);
		// The second line is the factory the bridge reads; it has no factory token here, so it follows no events either.
		expect(status.stdout).toBe(
			`online (${viaAccess("/bridge")}), 0 unanswered\nfactory http://127.0.0.1:7731 no factory token configured\n` +
				"events not followed (no factory token), no revision yet, 0 judgment events wait\n",
		);
		for (const output of [bridge.output(), said.stdout, said.stderr, status.stdout, status.stderr]) {
			expect(output).not.toContain(secret);
		}
		bridge.kill();

		// The environment overrides the file: its token, here the right one, over a file whose secret is wrong.
		const stale = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(stale);
		writeFileSync(
			join(stale, "credentials.json"),
			JSON.stringify({ url: "ws://127.0.0.1:9/bridge", accessClientId: token.clientId, accessClientSecret: "stale" }),
			{ mode: 0o600 },
		);
		const before = token.upgrades().length;
		const overridden = start({
			name: "otto link (environment)",
			args: [cli, "link"],
			env: { OTTO_HOME: stale, OTTO_URL: viaAccess("/bridge"), ...envToken(token.headers) },
		});
		children.push(overridden);
		await overridden.until("linked to Otto");
		expect(
			token
				.upgrades()
				.slice(before)
				.map((upgrade) => upgrade.status),
		).toEqual([101]);
		expect(overridden.output()).not.toContain(secret);
		overridden.kill();
	});

	/** `otto link` with `linkEnv`, expected to give up at once: its exit code and stderr. */
	const failedLink = async (linkEnv: Record<string, string>) => {
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		return promisify(execFile)(process.execPath, [cli, "link"], {
			cwd: root,
			env: { ...process.env, OTTO_HOME: home, OTTO_URL: viaAccess("/bridge"), ...linkEnv },
			timeout: 10_000,
		}).then(
			() => undefined,
			(error: { code: number; stderr: string }) => error,
		);
	};

	it("`otto link` refuses half a service token, naming the missing half", async () => {
		const halves: Array<[Record<string, string>, string]> = [
			[
				{ OTTO_ACCESS_CLIENT_ID: bridgeClientId, OTTO_ACCESS_CLIENT_SECRET: "" },
				"OTTO_ACCESS_CLIENT_SECRET is missing",
			],
			[{ OTTO_ACCESS_CLIENT_ID: "", OTTO_ACCESS_CLIENT_SECRET: "half-secret" }, "OTTO_ACCESS_CLIENT_ID is missing"],
		];
		for (const [halfEnv, missing] of halves) {
			const failed = await failedLink(halfEnv);
			expect(failed?.code).toBe(1);
			expect(failed?.stderr).toContain(missing);
			expect(failed?.stderr).not.toContain("half-secret");
		}
	});

	it("`otto link` refuses a secret that can't be a header, naming the field and never printing it", async () => {
		const secret = "leaky-secret\r\nX-Injected: yes";
		const failed = await failedLink({ OTTO_ACCESS_CLIENT_ID: bridgeClientId, OTTO_ACCESS_CLIENT_SECRET: secret });
		expect(failed?.code).toBe(1);
		expect(failed?.stderr).toContain("OTTO_ACCESS_CLIENT_SECRET has characters");
		expect(failed?.stderr).not.toContain("leaky-secret");
	});

	it("`otto link` won't send its service token over plain ws:// to another machine", async () => {
		const failed = await failedLink({
			OTTO_URL: "ws://otto.example.com/bridge",
			OTTO_ACCESS_CLIENT_ID: bridgeClientId,
			OTTO_ACCESS_CLIENT_SECRET: "plain-secret",
		});
		expect(failed?.code).toBe(1);
		expect(failed?.stderr).toContain("isn't encrypted");
		expect(failed?.stderr).not.toContain("plain-secret");
	});

	it("`otto link` with no token still dials an http:// URL as ws://, as before", async () => {
		access.login = bridgeLogin; // Let through without a token, as local `wrangler dev` would.
		access.loginExp = inSeconds(3_600);
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		const bridge = start({
			name: "otto link (http alias)",
			args: [cli, "link"],
			env: {
				OTTO_HOME: home,
				OTTO_URL: `http://127.0.0.1:${access.port}/bridge`,
				OTTO_ACCESS_CLIENT_ID: "",
				OTTO_ACCESS_CLIENT_SECRET: "",
			},
		});
		children.push(bridge);
		await bridge.until("linked to Otto");
		bridge.kill();
		access.login = null;
	});

	it("`otto link` won't send its token in the clear to a name, even localhost, which could resolve anywhere", async () => {
		const failed = await failedLink({
			OTTO_URL: "ws://localhost:8787/bridge",
			OTTO_ACCESS_CLIENT_ID: bridgeClientId,
			OTTO_ACCESS_CLIENT_SECRET: "named-secret",
		});
		expect(failed?.code).toBe(1);
		expect(failed?.stderr).toContain("isn't encrypted");
		expect(failed?.stderr).not.toContain("named-secret");
	});

	it("`otto link` and `otto status` never show the secret: not from a peer echoing it, nor from a URL holding it", async () => {
		const secret = "echoed+secret/0123";
		// A peer that takes the upgrade and echoes the token back: in a stray message, a refusal, and a close reason.
		const seen: Array<string | undefined> = [];
		const frame = (opcode: number, payload: Buffer) =>
			Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
		const peer = createServer();
		peer.on("upgrade", (request, socket) => {
			const echo = String(request.headers["cf-access-client-secret"]);
			seen.push(request.headers["cf-access-client-secret"] as string | undefined);
			const accept = createHash("sha1")
				.update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			// Welcomed first: a refusal before the welcome would fail the handshake.
			socket.write(frame(1, Buffer.from(JSON.stringify({ type: "welcome", protocol: 7 }))));
			socket.write(frame(1, Buffer.from(`you sent ${echo}`)));
			socket.write(frame(1, Buffer.from(JSON.stringify({ type: "refused", reason: `bad token ${echo}` }))));
			setTimeout(() => {
				const code = Buffer.from([0x0f, 0xa0]); // 4000
				socket.end(frame(8, Buffer.concat([code, Buffer.from(`echo ${echo}`)])));
			}, 500);
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", resolve));
		const peerPort = (peer.address() as { port: number }).port;
		// A proxy Node's environment proxying would use, with nothing exempted: the token must never reach it.
		const proxied: string[] = [];
		const proxy = createServer((request, response) => {
			proxied.push(`${request.method} ${request.url} ${JSON.stringify(request.headers)}`);
			response.writeHead(502).end();
		});
		proxy.on("connect", (request, socket) => {
			proxied.push(`CONNECT ${request.url}`);
			socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		});
		proxy.on("upgrade", (request, socket) => {
			proxied.push(`UPGRADE ${request.url} ${JSON.stringify(request.headers)}`);
			socket.destroy();
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
		try {
			// The URL holds the secret too, percent-encoded: in its path, as a password and in the query. Each form is
			// dialed with environment proxying on: as written, and as the URL parser normalizes it (leading whitespace
			// stripped, the scheme's case folded), which a check of the raw string would take for something else.
			const encoded = encodeURIComponent(secret);
			const written = `ws://bridge:${encoded}@127.0.0.1:${peerPort}/${encoded}/bridge?token=${encoded}`;
			for (const url of [written, ` \tWS${written.slice(2)}`]) {
				const home = mkdtempSync(join(tmpdir(), "otto-"));
				dirs.push(home);
				const proxyEnv = {
					NODE_USE_ENV_PROXY: "1",
					HTTP_PROXY: proxyUrl,
					http_proxy: proxyUrl,
					HTTPS_PROXY: proxyUrl,
					https_proxy: proxyUrl,
					NO_PROXY: "",
					no_proxy: "",
				};
				const linkEnv = {
					...proxyEnv,
					OTTO_HOME: home,
					OTTO_URL: url,
					OTTO_ACCESS_CLIENT_ID: bridgeClientId,
					OTTO_ACCESS_CLIENT_SECRET: secret,
				};
				const bridge = start({
					name: `otto link (echoing peer, ${JSON.stringify(url.slice(0, 4))})`,
					args: [cli, "link"],
					env: linkEnv,
				});
				children.push(bridge);
				await bridge.until("linked to Otto");
				const status = await promisify(execFile)(process.execPath, [cli, "status"], {
					cwd: root,
					env: { ...process.env, ...linkEnv },
				}).then(
					(result) => result,
					(error: { stdout: string; stderr: string }) => error,
				);
				await bridge.until("link closed (4000 echo");
				bridge.kill();
				expect(seen.at(-1)).toBe(secret);
				const output = bridge.output();
				for (const line of ["isn't Otto's (", "bad token [redacted]", "echo [redacted]"]) {
					expect(output).toContain(line);
				}
				// The path held the secret in a form redaction can't match: it isn't shown.
				expect(output).toContain(`linked to Otto at ws://127.0.0.1:${peerPort}/[path hidden]\n`);
				expect(status.stdout).toContain(`(ws://127.0.0.1:${peerPort}/[path hidden])`);
				for (const text of [output, status.stdout, status.stderr]) {
					for (const form of [secret, encoded, encoded.toLowerCase(), "echoed"]) expect(text).not.toContain(form);
				}
				// The token went straight to the loopback address, never through the proxy.
				expect(proxied, url).toEqual([]);
			}
		} finally {
			peer.close();
			peer.closeAllConnections?.();
			proxy.close();
			proxy.closeAllConnections?.();
		}
	});

	it("refuses everything without Access configured, naming what's missing", async () => {
		const bare = await startHost("wrangler dev, no Access", { OTTO_LOCAL_DEV: "false" });
		const response = await fetch(`http://127.0.0.1:${bare}/bridge`);
		expect(response.status).toBe(500);
		const message = await response.text();
		for (const name of ["ACCESS_ISSUER", "ACCESS_AUD", "OTTO_OWNER_EMAIL", "OTTO_BRIDGE_CLIENT_ID"]) {
			expect(message).toContain(name);
		}
	});
});
