// Settings → Character in the phone app, in a real browser: `wrangler dev` hosts Otto (scripted model; without Access,
// where every caller is the owner) and serves the app. The page's Chord socket goes through a proxy here, so a test can
// hold back or lose Otto's word on a save. That the bridge's token can't change the Character is in `access.e2e.test.ts`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium, type Page, type WebSocketRoute } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { config, freePort, start, wranglerBin } from "./processes.ts";

describe("Settings → Character in the phone app", () => {
	const dirs: string[] = [];
	const pageLog: string[] = [];
	let host: ReturnType<typeof start>;
	let port: number;
	let browser: Browser;
	let context: BrowserContext;

	const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
	const open = async () => {
		const page = await context.newPage();
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		page.on("pageerror", (error) => pageLog.push(`pageerror: ${error.message}`));
		await page.goto(`http://127.0.0.1:${port}/`);
		await reach(page, "up");
		return page;
	};
	const reach = (page: Page, value: string) =>
		eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe(value));
	const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
	const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });
	const form = (page: Page) => page.locator("#character-form");
	const openCharacter = async (page: Page) => {
		await page.getByRole("button", { name: /^Settings/ }).click();
		await page
			.getByRole("dialog", { name: "Settings" })
			.getByRole("button", { name: /^Character/ })
			.click();
		await form(page).waitFor();
	};
	const status = (page: Page, text: string | RegExp) =>
		eventually(async () => expect(await page.locator("#character-status").textContent()).toMatch(text));
	const values = async (page: Page) =>
		Promise.all(
			["Name", "Description", "Humor", "Honesty", "Initiative"].map((label) => field(page, label).inputValue()),
		);
	const say = async (page: Page, text: string) => {
		await field(page, "Say to Otto").fill(text);
		await button(page, "Send").click();
	};
	const lines = (page: Page) => page.locator("#log .line > .text").allTextContents();
	const said = (page: Page, text: string) =>
		eventually(async () => expect((await lines(page)).some((line) => line.includes(text))).toBe(true));
	const isFocused = (page: Page, id: string) =>
		eventually(async () => expect(await page.evaluate(() => document.activeElement?.id)).toBe(id));
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			modelCalls: number;
			lastModelRequest: { sections: Record<string, string> };
		};
	/** The page's Chord socket through here: `losing` keeps what Otto sends from the page. */
	const proxied = async () => {
		const proxy = { losing: false, socket: undefined as WebSocketRoute | undefined };
		await context.routeWebSocket(/\/chord$/, (ws) => {
			proxy.socket = ws;
			const server = ws.connectToServer();
			ws.onMessage((message) => server.send(message));
			const held: Array<string | Buffer> = [];
			server.onMessage((message) => {
				held.push(message);
				if (!proxy.losing) for (const each of held.splice(0)) ws.send(each);
			});
			const timer = setInterval(() => {
				if (!proxy.losing) for (const each of held.splice(0)) ws.send(each);
			}, 20);
			ws.onClose(() => {
				clearInterval(timer);
				void server.close();
			});
		});
		return proxy;
	};

	beforeAll(async () => {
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
	});
	beforeEach(async () => {
		onTestFailed(() => {
			process.stderr.write(`\n----- wrangler dev -----\n${host.output()}\n----- end of wrangler dev -----\n`);
			process.stderr.write(`\n----- page console -----\n${pageLog.join("\n")}\n----- end of page console -----\n`);
		});
		await context?.close();
		context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		// The tests share this Otto: each starts from its defaults.
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("Otto");
		await field(page, "Description").fill("");
		for (const dial of ["Humor", "Honesty", "Initiative"]) await field(page, dial).fill("50");
		await button(page, "Save").click();
		await status(page, /^(Saved\.|Nothing to save: nothing changed\.)$/);
		await page.close();
	});
	afterAll(async () => {
		await browser?.close();
		host?.kill();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("shows and saves the Character, with no line, for the header, Otto's lines, a reload and the next request", async () => {
		const page = await open();
		await say(page, "/character description <b>Dry</b>.");
		await said(page, "Description set: <b>Dry</b>.");
		await say(page, "/character honesty 90");
		await said(page, "Dial set. Honesty: 90");

		await openCharacter(page);
		expect(await page.getByRole("dialog", { name: "Character" }).isVisible()).toBe(true);
		expect(await values(page)).toEqual(["Otto", "<b>Dry</b>.", "50", "90", "50"]);
		const band = page.locator("#character-honesty-band");
		expect(await page.locator("#character-honesty-value").textContent()).toBe("90");
		const blunt = await band.textContent();
		expect(blunt).toMatch(/^Blunt/);
		await field(page, "Honesty").fill("10");
		expect(await page.locator("#character-honesty-value").textContent()).toBe("10");
		expect(await band.textContent()).toMatch(/^Very gentle/);
		expect(await form(page).textContent()).toContain(
			"Initiative changes what Otto does unprompted. It does not bypass approvals",
		);

		const before = await lines(page);
		const { modelCalls } = await debug();
		await field(page, "Name").fill("Ada");
		await field(page, "Humor").fill("95");
		await button(page, "Save").click();
		await status(page, /^Saved\.$/);
		expect(await page.locator("h1").textContent()).toBe("Ada");
		expect(new Set(await page.locator("#log .line.otto > .who").allTextContents())).toEqual(new Set(["Ada"]));
		expect(await lines(page)).toEqual(before);
		expect((await debug()).modelCalls).toBe(modelCalls);

		// Closed, back at the Conversation; opened again, and after a reload, it shows what was saved.
		await button(page, "Close").click();
		expect(await page.getByRole("dialog").count()).toBe(0);
		await openCharacter(page);
		const saved = ["Ada", "<b>Dry</b>.", "95", "10", "50"];
		expect(await values(page)).toEqual(saved);
		await page.reload();
		await reach(page, "up");
		await openCharacter(page);
		expect(await values(page)).toEqual(saved);
		await button(page, "Close").click();

		await say(page, "after the save");
		await said(page, 'heard "after the save"');
		const { character = "" } = (await debug()).lastModelRequest.sections;
		expect(character).toContain("Humor: very high.");
		expect(character).toContain("Honesty: very gentle.");

		// `/character` still works, and shows the next time.
		await say(page, "/character initiative 0");
		await said(page, "Dial set. Initiative: 0");
		await openCharacter(page);
		expect(await values(page)).toEqual([...saved.slice(0, 4), "0"]);
	}, 60_000);

	it("shows which field Otto refuses and why, keeping every edit", async () => {
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("a".repeat(33));
		await field(page, "Description").fill("b".repeat(501));
		await field(page, "Humor").fill("70");
		await button(page, "Save").click();
		await status(page, "Not saved. Check Name, Description.");
		await isFocused(page, "character-name");
		const tree = await page.getByRole("dialog").ariaSnapshot();
		expect(tree).toContain("A name is at most 32 characters: this one has 33.");
		expect(tree).toContain("A description is at most 500 characters: this one has 501.");
		const name = field(page, "Name");
		expect(await name.getAttribute("aria-invalid")).toBe("true");
		expect(await name.getAttribute("aria-describedby")).toContain("character-name-problem");
		expect(await values(page)).toEqual(["a".repeat(33), "b".repeat(501), "70", "50", "50"]);
		expect(await page.locator("h1").textContent()).toBe("Otto");

		await name.fill("Ada");
		expect(await name.getAttribute("aria-invalid")).toBe("false");
		await field(page, "Description").fill("Brief.");
		await button(page, "Save").click();
		await status(page, /^Saved\.$/);
		expect(await values(page)).toEqual(["Ada", "Brief.", "70", "50", "50"]);
	}, 60_000);

	it("says Saved only once Otto did; not confirmed when the link drops, keeping the edits to try again", async () => {
		const proxy = await proxied();
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("Ada");
		proxy.losing = true;
		await button(page, "Save").click();
		await status(page, /^Saving…$/);
		expect(await button(page, "Save").getAttribute("aria-disabled")).toBe("true");
		// Otto saved it, but the phone hasn't heard.
		const other = await (await browser.newContext()).newPage();
		await other.goto(`http://127.0.0.1:${port}/`);
		await eventually(async () => expect(await other.locator("h1").textContent()).toBe("Ada"));
		await status(page, /^Saving…$/);
		proxy.losing = false;
		await status(page, /^Saved\.$/);

		// Lost for good, and Otto stays out of reach.
		await field(page, "Name").fill("Grace");
		proxy.losing = true;
		await button(page, "Save").click();
		await eventually(async () => expect(await other.locator("h1").textContent()).toBe("Grace"));
		await other.context().close();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await proxy.socket?.close();
		await status(page, /^Not confirmed: the link to Otto dropped/);
		await field(page, "Humor").fill("80");
		await button(page, "Try again").click();
		await status(page, "Not saved: Otto can't be reached. Your changes are still here.");
		expect(await values(page)).toEqual(["Grace", "", "80", "50", "50"]);

		// Left and opened again, the edits are still there, and the page says so meanwhile.
		await page.keyboard.press("Escape");
		await isFocused(page, "settings-open");
		await button(page, "Settings not saved").click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: /^Character/ })
			.click();
		expect(await values(page)).toEqual(["Grace", "", "80", "50", "50"]);

		const elsewhere = await (await browser.newContext()).newPage();
		await elsewhere.goto(`http://127.0.0.1:${port}/`);
		await reach(elsewhere, "up");
		await say(elsewhere, "/character description Brief.");
		await said(elsewhere, "Description set: Brief.");
		await elsewhere.context().close();
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await reach(page, "up");
		// Read again, Otto has "Grace" but not the 80: the page still says so. The Description, changed elsewhere
		// meanwhile, shows that the read is in.
		await eventually(async () => expect(await field(page, "Description").inputValue()).toBe("Brief."));
		await status(page, "Not saved: Otto can't be reached. Your changes are still here.");
		await button(page, "Try again").click();
		await status(page, /^Saved\.$/);
		await button(page, "Close").click();
		expect(await button(page, "Settings").isVisible()).toBe(true);
		await openCharacter(page);
		expect(await values(page)).toEqual(["Grace", "Brief.", "80", "50", "50"]);

		// Discarded, edits give way to what Otto stores.
		await field(page, "Name").fill("Eve");
		await button(page, "Discard changes").click();
		await eventually(async () => expect(await values(page)).toEqual(["Grace", "Brief.", "80", "50", "50"]));
	}, 60_000);

	it("tells what came of a save left on its way", async () => {
		const proxy = await proxied();
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("a".repeat(33));
		proxy.losing = true;
		await button(page, "Save").click();
		await button(page, "Close").click();
		proxy.losing = false;
		await button(page, "Settings not saved").waitFor();
		expect(await page.locator("#answered").textContent()).toBe("Otto's Character: Not saved. Check Name.");
		await page.getByRole("button", { name: /^Settings/ }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: /^Character/ })
			.click();
		expect(await page.locator("#character-name-problem").textContent()).toContain("at most 32");
	}, 60_000);

	it("tells it on the list of settings too, when the owner went back there", async () => {
		const proxy = await proxied();
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("Ada");
		proxy.losing = true;
		await button(page, "Save").click();
		await button(page, "Back to Settings").click();
		proxy.losing = false;
		// By role, so only what the open dialog leaves to a screen reader.
		const told = page.getByRole("dialog", { name: "Settings" }).getByRole("status");
		await eventually(async () => expect(await told.allTextContents()).toEqual(["Otto's Character: Saved."]));
		expect(await page.locator("#answered").textContent()).toBe("");
		await button(page, "Close").click();
		await button(page, "Settings").click();
		expect(await told.allTextContents()).toEqual([""]);
	}, 60_000);

	it("keeps what is changed during a save when Character is left and opened again meanwhile", async () => {
		const proxy = await proxied();
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("Ada");
		proxy.losing = true;
		await button(page, "Save").click();
		await status(page, /^Saving…$/);
		// Back to what Otto stored before that save.
		await field(page, "Name").fill("Otto");
		await button(page, "Back to Settings").click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: /^Character/ })
			.click();
		await status(page, /^Saving…$/);
		proxy.losing = false;
		await status(page, "Saved, but not what you changed since.");
		expect(await field(page, "Name").inputValue()).toBe("Otto");
		expect(await page.locator("h1").textContent()).toBe("Ada");
		await button(page, "Save").click();
		await status(page, /^Saved\.$/);
		expect(await page.locator("h1").textContent()).toBe("Otto");
	}, 60_000);

	it("stops waiting for Otto's word over a link that stays open, to try again", async () => {
		const proxy = await proxied();
		const page = await open();
		await openCharacter(page);
		await field(page, "Name").fill("Ada");
		proxy.losing = true;
		await button(page, "Save").click();
		await status(page, /^Saving…$/);
		await button(page, "Try again").waitFor({ timeout: 30_000 });
		await status(page, "Not confirmed: Otto didn't answer in time.");
		expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up");
		expect(await field(page, "Name").inputValue()).toBe("Ada");
		proxy.losing = false;
		await button(page, "Try again").click();
		await status(page, /^Saved\.$/);
	}, 60_000);

	it("shows the Character once Otto can be reached", async () => {
		const page = await open();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await page.reload();
		await reach(page, "down");
		await button(page, "Settings").click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: /^Character/ })
			.click();
		await eventually(async () =>
			expect(await page.locator("#character-reading").textContent()).toContain("Otto can't be reached now"),
		);
		expect(await form(page).isVisible()).toBe(false);
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await reach(page, "up");
		await form(page).waitFor();
		expect(await field(page, "Name").inputValue()).toBe("Otto");
	}, 60_000);

	it("works by keyboard alone, with names and values for a screen reader", async () => {
		const page = await open();
		const log = await lines(page);
		await button(page, "Settings").focus();
		await page.keyboard.press("Enter");
		await isFocused(page, "settings-character");
		await page.keyboard.press("Enter");
		await isFocused(page, "settings-title");
		await form(page).waitFor();
		const tab = async (id: string) => {
			await page.keyboard.press("Tab");
			await isFocused(page, id);
		};
		await tab("settings-close");
		await tab("character-name");
		await page.keyboard.press("ControlOrMeta+A");
		await page.keyboard.type("Ada");
		await tab("character-description");
		await page.keyboard.type("Dry.");
		await tab("character-humor");
		await page.keyboard.press("End");
		await tab("character-honesty");
		await page.keyboard.press("ArrowRight");
		await tab("character-initiative");
		for (let i = 0; i < 11; i++) await page.keyboard.press("ArrowLeft");
		expect(await field(page, "Humor").getAttribute("aria-valuetext")).toMatch(/^100\. Witty/);
		expect(await field(page, "Honesty").getAttribute("aria-valuetext")).toMatch(/^51\. /);
		expect(await field(page, "Initiative").getAttribute("aria-valuetext")).toMatch(/^39\. Does what you ask/);
		const tree = await page.getByRole("dialog").ariaSnapshot();
		for (const node of ['dialog "Character"', 'textbox "Name"', 'textbox "Description"', 'slider "Initiative"']) {
			expect(tree).toContain(node);
		}
		await tab("character-save");
		await page.keyboard.press("Enter");
		await status(page, /^Saved\.$/);
		expect(await page.getByRole("status").filter({ hasText: "Saved." }).count()).toBe(1);
		await isFocused(page, "character-save");
		expect(await values(page)).toEqual(["Ada", "Dry.", "100", "51", "39"]);
		await button(page, "Back to Settings").press("Enter");
		await isFocused(page, "settings-character");
		await page.keyboard.press("Escape");
		await isFocused(page, "settings-open");
		expect(await lines(page)).toEqual(log);
	}, 60_000);

	it("fits a phone's view whatever the font, with a finger's room for each control", async () => {
		const page = await open();
		/** Every control shown: large enough, within the width, its label within it. */
		const check = async (where: string, within: string) => {
			const seen = await page.evaluate((within) => {
				const shown = [...document.querySelectorAll<HTMLElement>(within)].filter((node) => node.checkVisibility());
				return shown.map((node) => {
					const { left, right, width, height } = node.getBoundingClientRect();
					return { id: node.id, left, right, width, height, spills: node.scrollWidth > node.clientWidth + 1 };
				});
			}, within);
			expect(seen.length, where).toBeGreaterThan(0);
			for (const { id, left, right, width, height, spills } of seen) {
				expect(Math.min(width, height), `${id}, ${where}`).toBeGreaterThanOrEqual(44);
				expect(left, `${id}, ${where}`).toBeGreaterThanOrEqual(0);
				expect(right, `${id}, ${where}`).toBeLessThanOrEqual(360);
				expect(spills, `${id}, ${where}`).toBe(false);
			}
		};
		const controls = "#settings :is(button, input, textarea)";
		for (const spacing of ["0", "0.1em"]) {
			await page.evaluate((spacing) => {
				document.body.style.letterSpacing = spacing;
				for (const node of document.querySelectorAll<HTMLElement>("button, input, textarea")) {
					node.style.letterSpacing = spacing;
				}
			}, spacing);
			await check(`the header, ${spacing}`, "#settings-open");
			// It takes no height from the Conversation: on a short screen, a Needs you's decision needs all of it.
			const header = await page.evaluate(() => {
				const height = () => (document.querySelector("header") as HTMLElement).getBoundingClientRect().height;
				const settings = document.querySelector("#settings-open") as HTMLElement;
				const { top, bottom, left } = settings.getBoundingClientRect();
				// Its whole height takes a tap, also where it reaches past the header.
				const hit = [top + 0.5, bottom - 0.5].map((y) => document.elementFromPoint(left + 10, y)?.id);
				const shown = height();
				settings.style.display = "none";
				const without = height();
				settings.style.display = "";
				return { shown, without, top, hit };
			});
			expect(header.shown, spacing).toBe(header.without);
			expect(header.top, spacing).toBeGreaterThanOrEqual(0);
			expect(header.hit, spacing).toEqual(["settings-open", "settings-open"]);
			await button(page, "Settings").click();
			await check(`Settings, ${spacing}`, controls);
			await page
				.getByRole("dialog")
				.getByRole("button", { name: /^Character/ })
				.click();
			await form(page).waitFor();
			// "Discard changes" shows too.
			await field(page, "Humor").fill("80");
			await check(`Character, ${spacing}`, controls);
			const dialog = await page.locator("#settings").evaluate((node) => {
				const { top, bottom } = node.getBoundingClientRect();
				return { top, bottom, over: node.scrollWidth - node.clientWidth };
			});
			expect(dialog.over).toBe(0);
			expect(dialog.top).toBeGreaterThanOrEqual(0);
			expect(dialog.bottom).toBeLessThanOrEqual(640);
			// "Save" stays in view above the fields, and a field with the focus isn't under it.
			const save = await button(page, "Save").boundingBox();
			expect((save?.y ?? 641) + (save?.height ?? 0)).toBeLessThanOrEqual(640);
			await field(page, "Name").focus();
			for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
			const [slider, foot] = await Promise.all([
				field(page, "Initiative").boundingBox(),
				page.locator("#character-foot").boundingBox(),
			]);
			expect((slider?.y ?? 641) + (slider?.height ?? 0)).toBeLessThanOrEqual(foot?.y ?? 0);
			await button(page, "Discard changes").click();
			await button(page, "Close").click();
		}
	}, 60_000);
});
