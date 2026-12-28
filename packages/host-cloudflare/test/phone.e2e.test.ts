// The phone app end to end, through Access played by a local fake: `wrangler dev` runs the real Worker, which
// serves the built app's files to the owner's login alone and links the owner's Chord socket at `/chord`. The
// phone's own Chord client (`packages/phone`) holds the Conversation over Node's WebSocket, as the page does in a browser.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { PhoneLink, type PhoneState } from "../../phone/src/client.ts";
import { startFakeAccess } from "./fake-access.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const audience = "otto-phone-aud";
const ownerEmail = "owner@example.com";
const bridgeClientId = "otto-bridge.access";
const ownerLogin = { email: "Owner@Example.com", type: "app", sub: "owner" };
const strangerLogin = { email: "stranger@example.com", type: "app", sub: "stranger" };
const APP_FILES = [
	["/", "text/html"],
	["/app.js", "javascript"],
	["/app.css", "text/css"],
	["/GeistMarkdown.woff2", "font/woff2"],
	["/sw.js", "javascript"],
	["/manifest.webmanifest", "manifest+json"],
	["/icon.svg", "image/svg+xml"],
	["/icon-192.png", "image/png"],
	["/icon-512.png", "image/png"],
	["/apple-touch-icon.png", "image/png"],
] as const;

type Debug = {
	instance: string;
	chords: number;
	fetches: number;
	openSockets: Array<{ tags: string[]; caller: { role: string; expiresAt: number | null } | null }>;
};

describe("the phone app behind Access", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let access: Awaited<ReturnType<typeof startFakeAccess>>;
	let port: number;
	let env: Record<string, string>;
	const phones: PhoneLink[] = [];

	const viaAccess = (path: string) => `http://127.0.0.1:${access.port}${path}`;
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	const eventually = async (check: () => boolean | Promise<boolean>, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error("timed out");
			await sleep(50);
		}
	};

	/**
	 * The phone's client, linked through Access as whoever `access.login` is, from `origin` (Otto's page's own by
	 * default, as a browser sends it); `closes` gets the socket's close.
	 */
	const phone = async (origin = viaAccess("/").slice(0, -1)) => {
		const closes: Array<{ code: number; reason: string }> = [];
		const states: PhoneState[] = [];
		const link = new PhoneLink({
			dial: () => {
				const socket = new WebSocket(viaAccess("/chord").replace(/^http/, "ws"), {
					headers: { Origin: origin },
				} as unknown as string[]);
				socket.addEventListener("close", (event) => closes.push({ code: event.code, reason: event.reason }));
				return webSocketLink(socket as unknown as WebSocketLike);
			},
			onChange: (state) => states.push(state),
		});
		phones.push(link);
		// As the page does while the app is in the foreground.
		link.link();
		await link.start();
		const lines = () => link.state.entries.map((line) => `${line.who}: ${line.text}`);
		return { link, closes, states, lines };
	};

	beforeAll(async () => {
		port = await freePort();
		access = await startFakeAccess({ audience, target: port });
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		const vars = {
			ACCESS_ISSUER: access.issuer,
			ACCESS_AUD: audience,
			OTTO_OWNER_EMAIL: ownerEmail,
			OTTO_BRIDGE_CLIENT_ID: bridgeClientId,
		};
		const host = start({
			name: "wrangler dev",
			args: [
				wranglerBin,
				"dev",
				"-c",
				config,
				"--ip",
				"127.0.0.1",
				"--port",
				String(port),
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
		// The bridge, with its service token: `otto say` talks through it.
		access.serviceToken(bridgeClientId, "phone-secret");
		env = {
			OTTO_HOME: home,
			OTTO_URL: `ws://127.0.0.1:${access.port}/bridge`,
			OTTO_ACCESS_CLIENT_ID: bridgeClientId,
			OTTO_ACCESS_CLIENT_SECRET: "phone-secret",
		};
		const bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
	});
	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);
	afterAll(async () => {
		for (const link of phones) await link.close();
		for (const child of children) child.kill();
		await access?.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("serves the app to the owner's login, with its CSP", async () => {
		access.login = ownerLogin;
		for (const [path, type] of APP_FILES) {
			const response = await fetch(viaAccess(path));
			expect(response.status, path).toBe(200);
			expect(response.headers.get("content-type"), path).toContain(type);
			expect(response.headers.get("content-security-policy"), path).toContain("default-src 'none'");
			expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
			expect((await response.arrayBuffer()).byteLength, path).toBeGreaterThan(0);
		}
		const page = await (await fetch(viaAccess("/"))).text();
		expect(page).toContain("<title>Otto</title>");
		expect(page).toContain('<script type="module" src="/app.js"></script>');
		// No inline script for the CSP to allow.
		expect(page).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
		const csp = (await fetch(viaAccess("/"))).headers.get("content-security-policy") ?? "";
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("font-src 'self'");
		expect(csp).not.toContain("unsafe-inline");
	});

	it("serves an installable manifest and the home-screen tags", async () => {
		access.login = ownerLogin;
		const page = await (await fetch(viaAccess("/"))).text();
		expect(page).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />');
		expect(page).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1/);
		expect(page).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
		expect(page).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
		const manifest = (await (await fetch(viaAccess("/manifest.webmanifest"))).json()) as {
			name: string;
			display: string;
			start_url: string;
			scope: string;
			icons: Array<{ src: string; sizes: string; type: string }>;
		};
		expect(manifest).toMatchObject({ name: "Otto", display: "standalone", start_url: "/", scope: "/" });
		for (const size of ["192x192", "512x512"]) {
			const icon = manifest.icons.find((each) => each.sizes === size && each.type === "image/png");
			expect(icon, size).toBeDefined();
			const png = new Uint8Array(await (await fetch(viaAccess(icon?.src ?? ""))).arrayBuffer());
			// A PNG of that size: its signature, then IHDR's width and height.
			expect([...png.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
			const view = new DataView(png.buffer);
			expect(`${view.getUint32(16)}x${view.getUint32(20)}`).toBe(size);
		}
	});

	it("serves nothing of the app without a login, to another person, or to the bridge's token", async () => {
		const { fetches } = await debug();
		access.login = null;
		// Access sends a browser without a login to its login page.
		for (const [path] of APP_FILES) {
			const response = await fetch(viaAccess(path), { redirect: "manual" });
			expect(response.status, path).toBe(302);
			expect(response.headers.get("location"), path).toContain("/cdn-cgi/access/login?redirect_url=");
		}
		// Straight to the Worker, skipping Access: no JWT at all.
		for (const [path] of APP_FILES) expect((await fetch(`http://127.0.0.1:${port}${path}`)).status, path).toBe(401);
		access.login = strangerLogin;
		for (const path of [...APP_FILES.map(([file]) => file), "/chord"]) {
			const response = await fetch(viaAccess(path));
			expect(response.status, path).toBe(403);
			expect(await response.text(), path).not.toContain("<html");
		}
		const bridgeHeaders = { "CF-Access-Client-Id": bridgeClientId, "CF-Access-Client-Secret": "phone-secret" };
		access.login = null;
		for (const [path] of APP_FILES) {
			expect((await fetch(viaAccess(path), { headers: bridgeHeaders })).status, path).toBe(403);
		}
		// Any other path is still 404, the owner's too.
		access.login = ownerLogin;
		for (const path of ["/index.html", "/app.js.map", "/anything"])
			expect((await fetch(viaAccess(path))).status).toBe(404);
		// The bridge's route still refuses the owner.
		expect((await fetch(viaAccess("/bridge"))).status).toBe(403);
		// No request reached the object.
		expect((await debug()).fetches).toBe(fetches);
	});

	it("links the owner's phone at /chord: live lines both ways with `otto say`, answers streaming", async () => {
		access.login = ownerLogin;
		const exp = Math.floor(Date.now() / 1000) + 3_600;
		access.loginExp = exp;
		expect((await otto("say", "from the desk")).stdout).toMatch(/^heard "from the desk" \(line \d+\)\n$/);
		const { link, lines, states } = await phone();
		await eventually(() => link.state.reach === "up");
		// The owner's Chord socket is kept as the TUI's is: tagged `chord`, with the owner's login as its caller.
		expect((await debug()).openSockets).toContainEqual({
			tags: ["chord"],
			caller: { role: "owner", expiresAt: exp * 1000 },
		});
		await eventually(() => lines().includes("owner: from the desk"));

		// A line said elsewhere shows without reloading.
		const desk = await otto("say", "<b>bold</b> from otto say");
		await eventually(() => lines().includes(`otto: ${desk.stdout.trimEnd()}`));

		// A line said on the phone, answered as it streams, and in the Conversation `otto say` continues.
		await link.say("slow from the phone");
		await eventually(() => lines().some((line) => line.startsWith('otto: heard "slow from the phone"')), 30_000);
		expect(states.some((state) => state.answering && state.answer !== "")).toBe(true);
		const next = await otto("say", "after the phone");
		const [, said] =
			/\(line (\d+)\)/.exec(lines().find((line) => line.startsWith('otto: heard "slow from the phone"')) ?? "") ?? [];
		expect(next.stdout).toBe(`heard "after the phone" (line ${Number(said) + 1})\n`);
		await link.close();
	});

	it("refuses the owner's upgrade at /chord from any other origin, or none, before it reaches Otto", async () => {
		access.login = ownerLogin;
		access.loginExp = undefined;
		const { fetches } = await debug();
		/** An owner's upgrade through Access with these headers: Otto's answer, 101 or a refusal. */
		const upgrade = (headers: Record<string, string>) =>
			new Promise<number>((resolve) => {
				const ws = new WebSocket(viaAccess("/chord").replace(/^http/, "ws"), { headers } as unknown as string[]);
				ws.onopen = () => {
					ws.close();
					resolve(101);
				};
				ws.onerror = () => resolve(0);
			});
		// Not another scheme on Otto's host: `wrangler dev`'s proxy rewrites a header URL on its own host to its own origin,
		// scheme included. The route's unit test covers that one.
		for (const origin of ["http://evil.example.com", `http://localhost:${access.port}`, "null"]) {
			expect(await upgrade({ Origin: origin }), origin).toBe(0);
		}
		expect(await upgrade({})).toBe(0);
		// The refusals are the Worker's: 403, with why, and none reached the object.
		const refused = await fetch(viaAccess("/chord"), { headers: { Origin: "http://evil.example.com" } });
		expect(refused.status).toBe(403);
		expect(await refused.text()).toContain("only from Otto's page");
		expect((await debug()).fetches).toBe(fetches);
		// From Otto's own origin, the same login links.
		expect(await upgrade({ Origin: `http://127.0.0.1:${access.port}` })).toBe(101);
		// The bridge's service token needs no origin.
		access.login = null;
		expect(await upgrade({ "CF-Access-Client-Id": bridgeClientId, "CF-Access-Client-Secret": "phone-secret" })).toBe(
			101,
		);
	});

	it("closes the owner's phone link with 4002 when the owner's login ends, and the phone links again on its own", async () => {
		access.login = ownerLogin;
		access.loginExp = Math.floor(Date.now() / 1000) + 3;
		const { link, closes, states, lines } = await phone();
		await eventually(() => link.state.reach === "up");
		// The login Access gives the redial is a fresh one.
		access.loginExp = undefined;
		await eventually(() => closes.length > 0, 15_000);
		expect(closes[0]).toMatchObject({ code: 4002 });
		// Otto couldn't be reached for a while, said with since when; then the phone redialed and the Conversation goes on.
		await eventually(() => closes.length === 1 && link.state.reach === "up");
		const down = states.find((state) => state.reach === "down");
		expect(down?.since).toBeGreaterThan(0);
		await link.say("after the login was renewed");
		await eventually(() => lines().some((line) => line.startsWith('otto: heard "after the login was renewed"')));
		await link.close();
	});

	it("closes the link when the app is hidden and doesn't link again while hidden: the object hibernates", async () => {
		access.login = ownerLogin;
		access.loginExp = undefined;
		for (const each of phones) await each.close();
		const { link, closes } = await phone();
		await eventually(() => link.state.reach === "up");
		await eventually(async () => (await debug()).chords === 1);
		// The app is hidden: its link closes, so the object sees it close, and it doesn't link again while hidden.
		link.unlink();
		await eventually(() => closes.length === 1);
		await eventually(async () => (await debug()).chords === 0);
		const before = await debug();
		await sleep(20_000);
		const after = await debug();
		expect(closes).toHaveLength(1);
		expect(link.linked).toBe(false);
		// A new instance: the object hibernated with the app in the background (the bridge alone stayed linked).
		expect(after.instance).not.toBe(before.instance);
		expect(after.chords).toBe(0);
		// Visible again: it links and is live.
		link.link();
		await eventually(() => link.state.reach === "up");
		expect(await debug()).toMatchObject({ chords: 1 });
		await link.close();
	}, 60_000);
});
