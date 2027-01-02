// When each line of the Conversation was recorded, as the phone app shows it in a real browser: `wrangler dev` hosts Otto
// (scripted model; without Access, where every caller is the owner) and serves the app. `/debug/harness-clock` moves the
// clock Otto records its own lines and the owner's on, which is how a test crosses the owner's midnight.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Browser,
	type BrowserContextOptions,
	type CDPSession,
	chromium,
	type Locator,
	type Page,
} from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { config, freePort, start, wranglerBin } from "./processes.ts";

const DAY = 24 * 3_600_000;
const DESKTOP = { viewport: { width: 1_100, height: 800 } };
const NARROW = { viewport: { width: 360, height: 640 } };
/** Just wide enough for the times to be in the senders' rows, whatever the name. */
const ROW = { viewport: { width: 721, height: 800 } };
const PHONE = { ...NARROW, hasTouch: true, isMobile: true };

/** A zone `hours` ahead of UTC. */
const zoneAt = (hours: number) => (hours === 0 ? "Etc/GMT" : `Etc/GMT${hours > 0 ? "-" : "+"}${Math.abs(hours)}`);

describe("the times of the Conversation's lines in the phone app", () => {
	const dirs: string[] = [];
	const pageLog: string[] = [];
	let host: ReturnType<typeof start>;
	let port: number;
	let browser: Browser;
	/** Where it is about noon as the test starts, so that nothing crosses midnight by accident. */
	let hours: number;

	const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
	const newPage = async (options: BrowserContextOptions, zone = zoneAt(hours)) => {
		const context = await browser.newContext({ locale: "en-US", timezoneId: zone, ...options });
		const page = await context.newPage();
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		page.on("pageerror", (error) => pageLog.push(`pageerror: ${error.message}`));
		return page;
	};
	const load = async (page: Page) => {
		await page.goto(`http://127.0.0.1:${port}/`);
		await eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));
	};
	const open = async (options: BrowserContextOptions, zone?: string) => {
		const page = await newPage(options, zone);
		await load(page);
		return page;
	};
	const send = async (page: Page, text: string) => {
		await page.getByLabel("Say to Otto").fill(text);
		await page.getByRole("button", { name: "Send", exact: true }).click();
	};
	const said = (page: Page, text: string) =>
		eventually(async () =>
			expect((await page.locator("#log .line > .text").allTextContents()).join("\n")).toContain(text),
		);
	const line = (page: Page, text: string) => page.locator("#log .line").filter({ hasText: text }).last();
	const toggle = (of: Locator) => of.getByRole("button", { name: "Show timestamp", exact: true });
	const plain = (text: string) => text.replace(/\u202f/g, " ");
	/** The times seen on the page's lines: a hidden or clipped one isn't. */
	const seen = (page: Page) =>
		page.locator("#log .line").evaluateAll((lines) =>
			lines.map((each) =>
				[...each.querySelectorAll<HTMLElement>(".when > span")]
					.filter((time) => time.checkVisibility() && time.getBoundingClientRect().width > 1)
					.map((time) => time.textContent.replace(/\u202f/g, " "))
					.join("|"),
			),
		);
	/** The Conversation's rows: each divider's label, and each line's sender and first words. */
	const rows = (page: Page) =>
		page
			.locator("#log > li")
			.evaluateAll((all) =>
				all.map((row) =>
					row.matches(".day")
						? `— ${row.textContent}`
						: `${row.querySelector(".who")?.textContent}: ${row.querySelector(".text")?.textContent}`,
				),
			);
	/**
	 * Every line's height: as it is, with its exact time shown, and as it would be if the app had no
	 * times: without their elements, their classes, or room kept for them beside the sender.
	 */
	const heights = (page: Page) =>
		page.evaluate(() => {
			const lines = [...document.querySelectorAll<HTMLElement>("#log .line.timed")];
			const measure = () => lines.map((each) => each.getBoundingClientRect().height);
			const drawn = measure();
			for (const each of lines) each.classList.add("time-shown");
			const exact = measure();
			for (const each of lines) each.classList.remove("time-shown");
			const without = lines.map((each) => {
				const bare = each.cloneNode(true) as HTMLElement;
				bare.classList.remove("timed", "time-shown");
				for (const part of bare.querySelectorAll(".when, .show-time")) part.remove();
				const who = bare.querySelector<HTMLElement>(".who");
				if (who) who.style.padding = "0";
				each.after(bare);
				const { height } = bare.getBoundingClientRect();
				bare.remove();
				return height;
			});
			return { drawn, exact, without };
		});
	/** The lines whose compact time, or part of it, is over the sender's letters, over the text or off the page. */
	const crowded = (page: Page, letterSpacing: string) =>
		page.evaluate((spacing) => {
			const log = document.querySelector<HTMLElement>("#log");
			if (log === null) throw new Error("no log");
			log.style.letterSpacing = spacing;
			const rects = (node: Element | null) => {
				const range = document.createRange();
				if (node) range.selectNodeContents(node);
				return [...range.getClientRects()];
			};
			const found = [...log.querySelectorAll(".line.timed")].filter((each) => {
				const time = rects(each.querySelector(".when .short"));
				const words = [...rects(each.querySelector(".who")), ...rects(each.querySelector(".text"))];
				return (
					time.length === 0 ||
					time.some(
						(a) =>
							a.left < 0 ||
							a.right > innerWidth ||
							words.some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
					)
				);
			});
			log.style.letterSpacing = "";
			return found.map((each) => each.textContent);
		}, letterSpacing);
	/** A finger on the page: Chromium's own touch input, so the browser scrolls, taps and cancels as on a phone. */
	const finger = async (page: Page) => {
		const cdp: CDPSession = await page.context().newCDPSession(page);
		let [x, y] = [0, 0];
		const send = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: { x: number; y: number }[]) =>
			cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
		return {
			down: async (at: { x: number; y: number }) => {
				({ x, y } = at);
				await send("touchStart", [{ x, y }]);
			},
			/** Moves by `dx` and `dy`, in a few steps. */
			move: async (dx: number, dy: number) => {
				const [fromX, fromY] = [x, y];
				for (let step = 1; step <= 5; step++) {
					[x, y] = [fromX + (dx * step) / 5, fromY + (dy * step) / 5];
					await send("touchMove", [{ x, y }]);
				}
			},
			up: () => send("touchEnd", []),
		};
	};
	const middle = async (of: Locator) => {
		const box = await of.boundingBox();
		if (box === null) throw new Error("not drawn");
		return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	};
	/** Where the lines are, and each time shown in the swipe's column with its line's place in view. */
	const column = (page: Page) =>
		page.evaluate(() => {
			const view = document.querySelector("main")?.getBoundingClientRect() ?? new DOMRect();
			const lines = [...document.querySelectorAll<HTMLElement>("#log .line")];
			return {
				lefts: lines.map((each) => Math.round(each.getBoundingClientRect().left)),
				times: lines.flatMap((each) => {
					const time = each.querySelector<HTMLElement>(".arrived > span");
					const box = each.getBoundingClientRect();
					// Lines with their sender's row in view, or going on above it.
					const inView = box.top < view.bottom - 32 && box.bottom > view.top + 32;
					if (!time?.checkVisibility() || !inView) return [];
					const range = document.createRange();
					range.selectNodeContents(time);
					const at = range.getBoundingClientRect();
					const who = each.querySelector(".who")?.getBoundingClientRect() ?? new DOMRect();
					return [
						{
							text: time.textContent,
							height: box.height,
							above: box.top < view.top,
							/** In the sender's row, or for a line that goes on above the view, at the view's top. */
							row: Math.abs(at.top - who.top) < 1.5,
							within: at.top >= Math.max(box.top, view.top) && at.bottom <= Math.min(box.bottom, view.bottom),
							clear: at.left >= box.right && at.right <= innerWidth,
							owner: each.matches(".owner"),
						},
					];
				}),
				scroll: document.querySelector("main")?.scrollTop ?? -1,
			};
		});
	/**
	 * The page once all it shows as it opens is there, with the Conversation at its end. Otto's state comes in parts after
	 * `reach` is `up`, and the page is at its end after each, so being there isn't enough: later parts add the
	 * model's replies, then the factory's banner, then how each Needs you closed, which can take a second row.
	 */
	const opened = (page: Page) =>
		eventually(async () => {
			const now = await page.evaluate(async () => {
				// The app asked for it first, so it has fitted the lines to it by now.
				await document.fonts.load('1rem "Geist Markdown"');
				const main = document.querySelector("main");
				if (main === null) throw new Error("no Conversation");
				return {
					replies: document.querySelector("#log")?.textContent.includes('heard "'),
					banner: document.querySelector("#factory")?.checkVisibility(),
					unexplained: document.querySelectorAll('#log .controls[data-state="closed"]').length,
					atEnd: Math.abs(main.scrollHeight - main.clientHeight - main.scrollTop) < 1,
				};
			});
			expect(now).toEqual({ replies: true, banner: true, unexplained: 0, atEnd: true });
		});
	/** The page once the lines are back in their place, with no time shown. */
	const settled = (page: Page, before: { lefts: number[] }) =>
		eventually(async () => {
			const now = await column(page);
			expect(now.times).toEqual([]);
			expect(now.lefts).toEqual(before.lefts);
			return now;
		});
	const advance = async (ms: number) =>
		(await (await fetch(`http://127.0.0.1:${port}/debug/harness-clock?ms=${Math.round(ms)}`)).json()) as {
			harnessNow: number;
		};

	beforeAll(async () => {
		hours = 12 - new Date().getUTCHours();
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		dirs.push(state);
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", state);
		host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		await host.until("Ready on");
		browser = await chromium.launch();
		// What every test reads: a short exchange, a reply of several lines, and a Needs you.
		const page = await open(DESKTOP);
		await send(page, "hi");
		await said(page, 'heard "hi"');
		await send(page, "/memory");
		await said(page, "root Topic");
		await send(page, "unsure PR 78");
		await said(page, '"What to do about PR 78?"]');
		await eventually(async () => expect(await page.locator("#answer").isHidden()).toBe(true));
		await page.context().close();
	});
	beforeEach(() => {
		onTestFailed(() => {
			process.stderr.write(`\n----- wrangler dev -----\n${host.output()}\n----- end of wrangler dev -----\n`);
			process.stderr.write(`\n----- page console -----\n${pageLog.join("\n")}\n----- end of page console -----\n`);
		});
	});
	afterAll(async () => {
		await browser?.close();
		host?.kill();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("shows each line's local time beside its sender on desktop, in the owner's time zone, without hovering", async () => {
		const page = await open(DESKTOP);
		const times = await seen(page);
		expect(times.length).toBeGreaterThanOrEqual(6);
		for (const time of times) expect(time).toMatch(/^\d{1,2}:\d\d [AP]M$/);
		const needsYou = line(page, '"What to do about PR 78?"]');
		expect(await needsYou.locator(".controls").count()).toBe(1);
		// In its sender's row.
		const [who, when] = [await needsYou.locator(".who").boundingBox(), await needsYou.locator(".when").boundingBox()];
		expect(Math.abs((who?.y ?? 0) - (when?.y ?? 99))).toBeLessThan(1);
		const own = line(page, "hi").locator("..").locator(".line.owner").first();
		const datetime = (await own.locator(".when").getAttribute("datetime")) ?? "";
		const local = (zone: string) =>
			plain(new Date(datetime).toLocaleTimeString("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }));
		expect(times[0]).toBe(local(zoneAt(hours)));
		const away = await open(DESKTOP, "Asia/Kathmandu");
		expect((await seen(away))[0]).toBe(local("Asia/Kathmandu"));
		expect(local("Asia/Kathmandu")).not.toBe(times[0]);
		await page.context().close();
		await away.context().close();
	});

	it("shows none on a phone until the owner taps for one, in a line as tall as before", async () => {
		const page = await open(PHONE, "Asia/Kolkata");
		expect(new Set(await seen(page))).toEqual(new Set([""]));
		const own = page.locator("#log .line.owner").first();
		const size = async () => {
			const box = await own.boundingBox();
			return [box?.width, box?.height];
		};
		const before = await size();
		await toggle(own).tap();
		const exact = plain((await own.locator(".exact").textContent()) ?? "");
		expect(exact).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d\d:\d\d [AP]M GMT\+5:30$/);
		expect((await seen(page)).filter((time) => time !== "")).toEqual([exact]);
		expect(await size()).toEqual(before);
		// Otto's too, at the other side; it stays as the Conversation changes.
		const needsYou = line(page, '"What to do about PR 78?"]');
		await toggle(needsYou).tap();
		await send(page, "/budget");
		await said(page, "/budget");
		expect((await seen(page)).filter((time) => time !== "")).toHaveLength(2);
		// A finger's worth, all of it on the page.
		for (const button of await page.getByRole("button", { name: "Show timestamp" }).all()) {
			const box = await button.boundingBox();
			expect(box?.width).toBeGreaterThanOrEqual(44);
			expect(box?.height).toBeGreaterThanOrEqual(44);
			expect(box?.x).toBeGreaterThanOrEqual(0);
			expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(360);
		}
		expect(await page.evaluate(() => document.querySelector("main")?.scrollWidth)).toBe(360);
		await toggle(own).tap();
		expect((await seen(page)).filter((time) => time !== "")).toHaveLength(1);
		await page.context().close();
	});

	it.each([
		["desktop", DESKTOP],
		["phone", PHONE],
	])("gives a screen reader each line's exact time, and shows it by keyboard, on %s", async (_, options) => {
		const page = await open(options);
		const own = page.locator("#log .line.owner").first();
		const exact = (await own.locator(".exact").textContent()) ?? "";
		const snapshot = await own.ariaSnapshot();
		expect(plain(snapshot)).toContain(plain(exact));
		expect(snapshot).toContain('button "Show timestamp"');
		// The compact one would only repeat it.
		expect(plain(await own.locator(".when").ariaSnapshot())).not.toMatch(/\d [AP]M.*\d [AP]M/s);
		const [first, second] = await page.getByRole("button", { name: "Show timestamp" }).all();
		await first?.focus();
		await page.keyboard.press("Tab");
		expect(await second?.evaluate((node) => node === document.activeElement)).toBe(true);
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press("Enter");
		expect(await toggle(own).getAttribute("aria-pressed")).toBe("true");
		expect((await seen(page))[0]).toBe(plain(exact));
		await page.keyboard.press("Space");
		expect(await toggle(own).getAttribute("aria-pressed")).toBe("false");
		expect((await seen(page))[0]).not.toBe(plain(exact));
		await page.context().close();
	});

	it("adds no height to any line and covers no sender, at desktop or phone widths, whatever Otto's name", async () => {
		const pages = [await open(DESKTOP), await open(ROW), await open(NARROW), await open(PHONE)] as const;
		try {
			for (const name of ["Otto", "W".repeat(22), "W".repeat(32)]) {
				await send(pages[0], `/character name ${name}`);
				for (const page of pages) {
					await eventually(async () => expect(await page.locator("h1").textContent()).toBe(name));
					// The second fits a 360 px window's row, but not with room kept beside it.
					const { drawn, exact, without } = await heights(page);
					expect(drawn.length).toBeGreaterThan(0);
					expect(drawn).toEqual(without);
					expect(exact).toEqual(without);
					// On a phone none shows.
					if (page === pages[3]) continue;
					for (const spacing of ["normal", "0.1em"]) expect(await crowded(page, spacing), spacing).toEqual([]);
				}
			}
		} finally {
			await send(pages[0], "/character name Otto");
			await eventually(async () => expect(await pages[0].locator("h1").textContent()).toBe("Otto"));
			for (const page of pages) await page.context().close();
		}
	});

	it("shows no time on a line still being sent, nor on the answer Otto is still writing", async () => {
		const page = await open(DESKTOP);
		await send(page, `a line long enough to be answered slowly ${"word ".repeat(12)}`);
		await page.locator("#answer .line.otto").waitFor();
		// Not a command: Otto records one at once, also while it answers, so it is being sent only for a moment.
		await send(page, "this waits its turn");
		await page.locator("#outbox .sending").waitFor();
		const times = await page.evaluate(() => ({
			answer: document.querySelectorAll("#answer .line").length,
			sending: document.querySelectorAll("#outbox .sending").length,
			times: document.querySelectorAll(":is(#answer, #outbox) :is(time, .show-time)").length,
		}));
		expect(times).toEqual({ answer: 1, sending: 1, times: 0 });
		await said(page, 'heard "this waits its turn"');
		await eventually(async () => {
			expect(await page.locator("#answer").isHidden()).toBe(true);
			expect(await page.locator("#outbox .line").count()).toBe(0);
		});
		for (const time of await seen(page)) expect(time).toMatch(/^\d{1,2}:\d\d [AP]M$/);
		await page.context().close();
	});

	it("shows each line's time beside it while a finger swipes left on a phone, and hides it as the finger lifts", async () => {
		const page = await open(PHONE);
		// Lines of several rows, then short ones, so that more than the three it needs are in view.
		await send(page, `rows\n${"and more\n".repeat(4)}end`);
		await said(page, 'heard "rows');
		await send(page, "short");
		await said(page, 'heard "short"');
		const before = await column(page);
		expect(before.times).toEqual([]);
		const touch = await finger(page);
		await touch.down({ x: 300, y: 300 });
		await touch.move(-40, 4);
		// One to one, past the slop.
		const partly = (before.lefts[0] ?? 0) - ((await column(page)).lefts[0] ?? 0);
		expect(partly).toBeGreaterThanOrEqual(30);
		expect(partly).toBeLessThanOrEqual(40);
		await touch.move(-160, 10);
		const during = await column(page);
		expect(during.times.length).toBeGreaterThanOrEqual(3);
		expect(new Set(during.times.map(({ owner }) => owner)).size).toBe(2);
		for (const time of during.times) {
			expect(time.text).toMatch(/^\d{1,2}:\d\d [AP]M$/);
			expect(time, JSON.stringify(time)).toMatchObject({ within: true, clear: true });
			if (!time.above) expect(time.row).toBe(true);
		}
		const heights = during.times.map(({ height }) => height);
		expect(Math.max(...heights)).toBeGreaterThan(Math.min(...heights) * 1.5);
		// Every line by as much, no further than the column is wide.
		const moved = before.lefts.map((left, i) => left - (during.lefts[i] ?? 0));
		expect(new Set(moved)).toEqual(new Set([76]));
		expect(during.scroll).toBe(before.scroll);
		await touch.up();
		expect((await settled(page, before)).scroll).toBe(before.scroll);
		// As many in wider letters, as CI's system font has: they wrap the header, which leaves the lines less room.
		await page.evaluate(() => {
			document.body.style.letterSpacing = "0.1em";
			const main = document.querySelector("main");
			main?.scrollTo({ top: main.scrollHeight });
		});
		await touch.down({ x: 300, y: 300 });
		await touch.move(-200, 0);
		expect((await column(page)).times.length).toBeGreaterThanOrEqual(3);
		await touch.up();
		await page.context().close();
	});

	it("scrolls with a finger that moves up or down, and leaves one that moves right alone", async () => {
		const page = await open(PHONE);
		await send(page, `tall\n${"row\n".repeat(30)}end`);
		await said(page, 'heard "tall');
		await page.evaluate(() => document.querySelector("main")?.scrollTo({ top: 200 }));
		const before = await column(page);
		const touch = await finger(page);
		await touch.down({ x: 180, y: 300 });
		await touch.move(-10, 120);
		// Once it scrolls, a turn to the left is no swipe.
		await touch.move(-150, 0);
		const scrolling = await column(page);
		expect(scrolling.times).toEqual([]);
		expect(scrolling.lefts).toEqual(before.lefts);
		await touch.up();
		await eventually(async () => expect((await column(page)).scroll).toBeLessThan(150));
		await touch.down({ x: 100, y: 300 });
		await touch.move(150, 5);
		expect(await column(page)).toMatchObject({ times: [], lefts: before.lefts });
		await touch.move(-250, 0);
		expect(await column(page)).toMatchObject({ times: [], lefts: before.lefts });
		await touch.up();
		// In a line that goes on above and below the view, the time is in view.
		await page.evaluate(() => {
			const all = [...document.querySelectorAll<HTMLElement>("#log .line.owner")];
			const tall = all.at(-1)?.getBoundingClientRect();
			document.querySelector("main")?.scrollBy({ top: (tall?.top ?? 0) + 100 - 60 });
		});
		await touch.down({ x: 300, y: 300 });
		await touch.move(-150, 0);
		const { times } = await column(page);
		expect(times.filter(({ above }) => above)).toHaveLength(1);
		for (const time of times) expect(time, JSON.stringify(time)).toMatchObject({ within: true, clear: true });
		await touch.up();
		await settled(page, before);
		await page.context().close();
	});

	it("lets a tap on a link, a Needs you's button or a clock through, but not a swipe that starts there", async () => {
		const page = await open(PHONE);
		const opened: string[] = [];
		await page.context().route("https://example.com/**", (route) => route.fulfill({ body: "there" }));
		page.context().on("page", (popup) => opened.push(popup.url()));
		await send(page, "see [the notes on it](https://example.com/notes)");
		const link = page.locator("#log .line.otto .link").last();
		await link.waitFor();
		await send(page, "unsure PR 79");
		const asked = line(page, '"What to do about PR 79?"]');
		await asked.locator(".controls button").first().waitFor();
		await eventually(async () => expect(await page.locator("#answer").isHidden()).toBe(true));
		const touch = await finger(page);
		const before = await column(page);
		const dismiss = asked.getByRole("button", { name: /^Dismiss/ });
		const answer = asked.locator(".controls .actions button").first();
		for (const target of [link, dismiss, answer, toggle(asked)]) {
			await target.scrollIntoViewIfNeeded();
			const from = await middle(target);
			// A short one, which ends on what it started on; then a whole one, and one back to where it started.
			for (const moves of [[-12], [-90], [-60, 60]]) {
				await touch.down(from);
				for (const dx of moves) await touch.move(dx, 0);
				await touch.up();
				await settled(page, before);
			}
		}
		await page.waitForTimeout(500);
		expect(opened).toEqual([]);
		expect(await toggle(asked).getAttribute("aria-pressed")).toBe("false");
		expect(await asked.locator(".controls button").count()).toBeGreaterThan(1);
		expect(await asked.locator(".controls .state").textContent()).toBe("");

		await toggle(asked).tap();
		expect(await toggle(asked).getAttribute("aria-pressed")).toBe("true");
		const popup = page.context().waitForEvent("page");
		await link.tap();
		expect((await popup).url()).toContain("example.com/notes");
		await page.bringToFront();
		await answer.tap();
		await eventually(async () => expect(await dismiss.count()).toBe(0));
		// And Dismiss, on another.
		await eventually(async () => expect(await page.locator("#answer").isHidden()).toBe(true));
		await send(page, "unsure PR 80");
		const other = line(page, '"What to do about PR 80?"]').getByRole("button", { name: /^Dismiss/ });
		await other.tap();
		await eventually(async () => expect(await other.count()).toBe(0));
		await page.context().close();
	});

	it("shows and hides the times at once, with no slide back, when the owner asked for less motion", async () => {
		const page = await open({ ...PHONE, reducedMotion: "reduce" });
		await opened(page);
		const before = await column(page);
		const touch = await finger(page);
		await touch.down({ x: 300, y: 300 });
		await touch.move(-120, 0);
		expect((await column(page)).times.length).toBeGreaterThan(0);
		// Nothing left to animate once the finger is up.
		await page.evaluate(() => {
			addEventListener("touchend", () => {
				document.body.dataset.animations = String(document.getAnimations().length);
			});
		});
		await touch.up();
		expect(await page.evaluate(() => document.body.dataset.animations)).toBe("0");
		expect(await column(page)).toEqual(before);
		await page.context().close();
	});

	it("hides the times as the finger lifts, also when a mouse was pressed during the swipe", async () => {
		const page = await open(PHONE);
		const before = await column(page);
		const touch = await finger(page);
		await touch.down({ x: 300, y: 300 });
		await touch.move(-120, 0);
		// Playwright's mouse turns into a finger here: a press as a mouse beside the touchscreen sends it.
		const pressed = await page.evaluate(() => {
			const main = document.querySelector("main");
			const mouse = { pointerId: 99, pointerType: "mouse", isPrimary: true, bubbles: true, clientX: 150, clientY: 300 };
			main?.dispatchEvent(new PointerEvent("pointerdown", mouse));
			main?.dispatchEvent(new PointerEvent("pointerup", mouse));
			return main?.className;
		});
		expect(pressed).toBe("swiped");
		// The swipe goes on, and ends with the finger.
		await touch.move(20, 0);
		expect((await column(page)).times.length).toBeGreaterThan(0);
		await touch.up();
		await settled(page, before);
		await page.context().close();
	});

	it("doesn't move the lines when a mouse drags them", async () => {
		const page = await open(DESKTOP);
		await opened(page);
		const before = await column(page);
		await page.mouse.move(700, 300);
		await page.mouse.down();
		await page.mouse.move(400, 300, { steps: 5 });
		expect(await column(page)).toEqual(before);
		await page.mouse.up();
		expect(await column(page)).toEqual(before);
		await page.context().close();
	});

	// Last: Otto's clock stays ahead from here on.
	it("puts lines either side of the owner's midnight under dividers of their own, worded again as the day changes", async () => {
		const { harnessNow } = await advance(0);
		// The owner is on UTC. Not the next midnight but the one after, so it is ahead at any hour the test runs: the lines
		// before are of earlier days.
		const midnight = (Math.floor(harnessNow / DAY) + 2) * DAY;
		const page = await newPage(DESKTOP, "Etc/GMT");
		// The page's own clock, a minute before midnight.
		await page.clock.install({ time: midnight - 60_000 });
		await load(page);
		// Owner commands: a model's reply is stamped by the real clock.
		await advance(midnight - 30_000 - harnessNow);
		const count = await page.locator("#log .line").count();
		await send(page, "/audit");
		await eventually(async () => expect(await page.locator("#log .line").count()).toBe(count + 2));
		expect((await rows(page)).slice(-3)).toEqual(["— Today", "You: /audit", expect.stringMatching(/^Otto: /)]);
		await advance(60_000);
		// The day changes under an open page, with nothing new said.
		await page.clock.fastForward(120_000);
		await eventually(async () => expect((await rows(page)).at(-3)).toBe("— Yesterday"));
		await send(page, "/needs");
		await eventually(async () => expect(await page.locator("#log .line").count()).toBe(count + 4));
		expect((await rows(page)).slice(-6)).toEqual([
			"— Yesterday",
			"You: /audit",
			expect.stringMatching(/^Otto: /),
			"— Today",
			"You: /needs",
			expect.stringMatching(/^Otto: /),
		]);
		expect((await seen(page)).slice(-4)).toEqual(["11:59 PM", "11:59 PM", "12:00 AM", "12:00 AM"]);
		// Two hours west, both are on the same day.
		const west = await newPage(PHONE, "Etc/GMT+2");
		await west.clock.install({ time: midnight + 60_000 });
		await load(west);
		await eventually(async () => expect(await west.locator("#log .line").count()).toBe(count + 4));
		const together = (await rows(west)).slice(-5);
		expect(together[0]).toBe("— Today");
		expect(together.slice(1).filter((row) => row.startsWith("—"))).toEqual([]);
		await page.context().close();
		await west.context().close();
	});
});
