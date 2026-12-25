// The phone's factory banner end to end, in a real browser at phone width: `wrangler dev` runs the real Worker,
// which serves the built app (no Access: `OTTO_LOCAL_DEV`), the real `otto link` reads the fake factory, and Chromium
// shows the page.
// The factory and the bridge stop and come back while the page stays open: the banner follows, without a reload.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { FACTORY_TOKEN, type FakeFactory, startFakeFactory } from "../../factory-bridge/test/fake-factory.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const DOWN = "The factory can't be reached";

describe("the phone's banner when the factory can't be reached", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let bridge: ReturnType<typeof start> | undefined;
	let browser: Browser;
	let page: Page;
	const pageLog: string[] = [];

	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	const banner = () => page.locator("#factory");
	const bannerText = async () => ((await banner().isVisible()) ? ((await banner().textContent()) ?? "") : "");
	const eventually = async (check: () => boolean | Promise<boolean>, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out; the banner says ${JSON.stringify(await bannerText())}`);
			await sleep(100);
		}
	};
	const linkBridge = async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
	};
	/** The page as laid out now: whether anything is wider than the viewport, and where the banner and composer are. */
	const layout = () =>
		page.evaluate(() => {
			const box = (id: string) => {
				const rect = (document.getElementById(id) as HTMLElement).getBoundingClientRect();
				return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
			};
			return {
				width: window.innerWidth,
				height: window.innerHeight,
				scrollWidth: document.documentElement.scrollWidth,
				banner: box("factory"),
				composer: box("composer"),
				send: box("send"),
			};
		});

	beforeAll(async () => {
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		// Short: the bridge's Unix socket lives here.
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		// On a port that stays this file's while the factory is down: it comes back on it.
		factory = await startFakeFactory({ port: await freePort() });
		env = {
			OTTO_HOME: home,
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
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
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		browser = await chromium.launch();
		page = await browser.newPage({ viewport: { width: 360, height: 640 } });
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		// The page's clock, so a test can move it on: it runs as the real one until then.
		await page.clock.install();
		await page.goto(`http://127.0.0.1:${port}/`);
		await eventually(async () => (await page.evaluate(() => document.body.dataset.reach)) === "up");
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
		await factory?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("with no bridge linked and no Snapshot yet, says the factory can't be reached and there is no Snapshot", async () => {
		await eventually(async () => (await bannerText()) !== "");
		expect(await bannerText()).toBe(`${DOWN} · no Snapshot yet`);
	});

	it("goes away once the bridge links to a factory it reaches, without a reload", async () => {
		await linkBridge();
		await eventually(async () => (await bannerText()) === "");
		// A read refreshes Otto's Snapshot.
		expect((await otto("say", "what's running?")).stdout).toContain("factory_status answered:");
	});

	it("with the bridge linked but the factory down, says so with the Snapshot's age, fitting the phone's width", async () => {
		await factory.stop();
		// The bridge's follower loses the stream, can't open it again, and tells Otto.
		await eventually(async () => (await bannerText()) !== "", 45_000);
		expect(await bannerText()).toBe(`${DOWN} · Snapshot from less than a minute ago`);
		for (const width of [360, 390, 430]) {
			await page.setViewportSize({ width, height: 640 });
			const seen = await layout();
			expect(seen.scrollWidth, `${width}px`).toBeLessThanOrEqual(width);
			expect(seen.banner.left, `${width}px`).toBeGreaterThanOrEqual(0);
			expect(seen.banner.right, `${width}px`).toBeLessThanOrEqual(width);
			// The composer is on screen, under the banner, with its button whole.
			expect(seen.composer.top, `${width}px`).toBeGreaterThan(seen.banner.bottom);
			expect(seen.composer.bottom, `${width}px`).toBeLessThanOrEqual(seen.height);
			expect(seen.send.right, `${width}px`).toBeLessThanOrEqual(width);
		}
		expect(await page.locator("#send").isVisible()).toBe(true);
		expect(await page.locator("#input").isVisible()).toBe(true);
	});

	it("counts the Snapshot's age up on the phone while the app stays open", async () => {
		await page.clock.fastForward("02:00");
		await eventually(async () => (await bannerText()) === `${DOWN} · Snapshot from 2 minutes ago`);
		await page.clock.fastForward("01:00:00");
		await eventually(async () => (await bannerText()) === `${DOWN} · Snapshot from 1 hour ago`);
	});

	it("goes away once the factory can be reached again, without a reload", async () => {
		// The factory comes back where the bridge looks for it; a read reaches it at once (the follower would too, later).
		factory = await startFakeFactory({ port: Number(new URL(factory.url).port) });
		await otto("say", "what's running now the factory is back?");
		await eventually(async () => (await bannerText()) === "");
	});

	it("with the bridge not linked, says the factory can't be reached with the Snapshot's age", async () => {
		const exited = new Promise((resolve) => bridge?.child.once("exit", resolve));
		bridge?.kill("SIGTERM");
		await exited;
		await eventually(async () => (await bannerText()) !== "");
		// An age, not "no Snapshot": the read after the factory came back refreshed it (the page's clock, moved on by the
		// test, is ahead of Otto's, so the age is worded from the page's).
		expect(await bannerText()).toMatch(
			new RegExp(`^${DOWN} · Snapshot from (less than a minute|\\d+ (minute|hour)s?) ago$`),
		);
		expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up");
	});
});
