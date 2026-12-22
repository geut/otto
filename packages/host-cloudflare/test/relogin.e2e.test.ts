// The installed phone app logging in again, in a real browser: Chromium opens the app as an installed app (`--app`,
// display mode standalone) on `wrangler dev` behind the fake Access, which sends a browser without a login through its
// login page (on another origin, as the team's domain is) and back with a cookie. The login is short, so the object
// closes the app's link with 4002 at its end, and Access then refuses the app until the owner logs in again.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { startFakeAccess } from "./fake-access.ts";
import { config, freePort, sleep, start, wranglerBin } from "./processes.ts";

const audience = "otto-relogin-aud";
const ownerLogin = { email: "owner@example.com", type: "app", sub: "owner" };
const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

type Debug = { openSockets: Array<{ tags: string[]; caller: { role: string; expiresAt: number | null } | null }> };

describe("the installed phone app when the owner's Access login ends", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let access: Awaited<ReturnType<typeof startFakeAccess>>;
	let port: number;
	let browser: BrowserContext;
	let app: Page;
	const pageLog: string[] = [];

	const appUrl = () => `http://127.0.0.1:${access.port}/`;
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	const reach = () => app.evaluate(() => document.body.dataset.reach);
	const eventually = async (check: () => boolean | Promise<boolean>, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error("timed out");
			await sleep(100);
		}
	};
	/** Every reach the page has shown since this was called, in order (watched in the page, so none is missed). */
	const watchReach = async () => {
		await app.evaluate(() => {
			const seen: string[] = [document.body.dataset.reach ?? ""];
			(window as unknown as { reaches: string[] }).reaches = seen;
			new MutationObserver(() => seen.push(document.body.dataset.reach ?? "")).observe(document.body, {
				attributes: true,
				attributeFilter: ["data-reach"],
			});
		});
		return () => app.evaluate(() => (window as unknown as { reaches: string[] }).reaches);
	};

	beforeAll(async () => {
		port = await freePort();
		access = await startFakeAccess({ audience, target: port });
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const profile = mkdtempSync(join(tmpdir(), "otto-e2e-browser-"));
		dirs.push(state, profile);
		const vars = {
			ACCESS_ISSUER: access.issuer,
			ACCESS_AUD: audience,
			OTTO_OWNER_EMAIL: ownerLogin.email,
			OTTO_BRIDGE_CLIENT_ID: "otto-bridge.access",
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
		// Nobody is logged in: the browser gets in only through the login page, which logs the owner in (GitHub or a PIN).
		access.login = null;
		access.loginAs = ownerLogin;
		// The first login lasts long enough to open the app, and ends while it is open.
		access.loginExp = inSeconds(12);
		// The app as installed: its own window, in standalone display mode, opened at its start URL.
		// Full Chromium (new headless), not the headless shell, which has no app windows.
		browser = await chromium.launchPersistentContext(profile, {
			channel: "chromium",
			viewport: { width: 390, height: 844 },
			args: [`--app=${appUrl()}`],
		});
		await eventually(() => browser.pages().some((page) => page.url().startsWith(appUrl()))).catch((error) => {
			throw new Error(`${error}: ${browser.pages().map((page) => page.url())} ${access.loginPages}`);
		});
		app = browser.pages().find((page) => page.url().startsWith(appUrl())) as Page;
		app.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
	});
	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
			process.stderr.write(`\n----- page console -----\n${pageLog.join("\n")}\n----- end of page console -----\n`);
		}),
	);
	afterAll(async () => {
		await browser?.close();
		for (const child of children) child.kill();
		await access?.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("opens as an installed app through Access's login, and links", async () => {
		expect(await app.evaluate(() => matchMedia("(display-mode: standalone)").matches)).toBe(true);
		expect(access.loginPages).toEqual([appUrl()]);
		await eventually(async () => (await reach()) === "up");
		expect(await app.locator("#login").isHidden()).toBe(true);
	});

	it("says the login ended, not that Otto can't be reached, once Access refuses the app", async () => {
		const reaches = await watchReach();
		// The object closes the link at the login's end (4002); the redial is refused at Access, and the app asks why.
		await eventually(async () => (await reach()) === "logged_out", 30_000);
		const status = (await app.locator("#status").textContent()) ?? "";
		expect(status).toContain("Your login ended");
		expect(status).not.toContain("can't be reached");
		await expect(app.locator("#login").isVisible()).resolves.toBe(true);
		expect(await app.locator("#send").isDisabled()).toBe(true);
		// It stays that way, without dialing on: no upgrade after the one Access refused, and no login page on its own.
		const upgrades = access.upgrades.length;
		await sleep(3_000);
		expect(await reach()).toBe("logged_out");
		expect(access.upgrades.length).toBe(upgrades);
		expect(access.loginPages).toHaveLength(1);
		expect(await reaches()).toContain("logged_out");
		expect((await debug()).openSockets.filter((socket) => socket.tags.includes("chord"))).toEqual([]);
	});

	it("logs in again through Access from the installed app and comes back to it, linked, saying lines", async () => {
		// The login Access gives now lasts an hour.
		access.loginExp = inSeconds(3_600);
		await app.locator("#login").click();
		await eventually(() => access.loginPages.length === 2);
		// Through the login page, on another origin, and back to the app's start URL, in the same installed window.
		expect(access.loginPages[1]).toBe(appUrl());
		await eventually(async () => app.url() === appUrl() && (await reach().catch(() => "")) === "up");
		expect(await app.evaluate(() => matchMedia("(display-mode: standalone)").matches)).toBe(true);
		expect(await app.locator("#login").isHidden()).toBe(true);
		// Linked with the new login.
		await eventually(async () =>
			(await debug()).openSockets.some(
				(socket) => socket.tags.includes("chord") && socket.caller?.expiresAt === (access.loginExp ?? 0) * 1000,
			),
		);
		// The Conversation is live, and the composer says lines again.
		await app.locator("#input").fill("back after logging in");
		await app.locator("#send").click();
		await eventually(async () =>
			(await app.locator("#log .line.otto .text").allTextContents()).some((text) =>
				text.startsWith('heard "back after logging in"'),
			),
		);
		expect(await app.locator("#log .line.owner .text").allTextContents()).toContain("back after logging in");
	});

	it("redials a dropped link without asking the owner to log in while the login holds", async () => {
		const reaches = await watchReach();
		const logins = access.loginPages.length;
		const upgrades = access.upgrades.length;
		// The network drops the app's socket; Access and the login are as they were.
		access.dropSockets();
		await eventually(async () => (await reaches()).includes("down"));
		await eventually(async () => (await reach()) === "up");
		expect(await reaches()).not.toContain("logged_out");
		expect(await app.locator("#login").isHidden()).toBe(true);
		expect(access.loginPages).toHaveLength(logins);
		expect(access.upgrades.slice(upgrades).at(-1)?.status).toBe(101);
		await app.locator("#input").fill("after the drop");
		await app.locator("#send").click();
		await eventually(async () =>
			(await app.locator("#log .line.otto .text").allTextContents()).some((text) =>
				text.startsWith('heard "after the drop"'),
			),
		);
	});
	it("opens at a Needs you from its notification's URL through Access's login, and marks its line", async () => {
		// Otto raises a Needs you.
		await app.locator("#input").fill("unsure PR 11");
		await app.locator("#send").click();
		let id = "";
		await eventually(async () => {
			const text = (await app.locator("#log").textContent()) ?? "";
			id = /\[Needs you ([0-9a-f]{8}): "What to do about PR 11\?"\]/.exec(text)?.[1] ?? "";
			return id !== "";
		});
		// The login ends (its cookie is gone), and the owner taps the notification: the app opens at its URL, which Access
		// sends through its login page and back.
		await browser.clearCookies();
		const logins = access.loginPages.length;
		await app.goto(`${appUrl()}?needs-you=${id}`);
		await eventually(() => access.loginPages.length === logins + 1);
		expect(access.loginPages.at(-1)).toBe(`${appUrl()}?needs-you=${id}`);
		const marked = app.locator("#log .line.marked");
		await eventually(async () => (await marked.count().catch(() => 0)) === 1);
		expect(await marked.locator(".text").textContent()).toContain(`[Needs you ${id}: "What to do about PR 11?"]`);
		expect(await marked.isVisible()).toBe(true);
		await eventually(() => app.url() === appUrl());
	});
});
