// Answering a Needs you from the phone app's own controls, in a real browser: `wrangler dev` hosts Otto (scripted model,
// scripted Second opinion) and serves the app, and the real `otto link` in a temp project makes the writes the owner lets
// through. The page's Chord socket goes through a proxy here, so a test can lose Otto's word on an answer.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Browser, type BrowserContext, chromium, type Page, type WebSocketRoute, webkit } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { cli, config, freePort, sleep, start, wranglerBin } from "./processes.ts";

describe("a Needs you's controls in the phone app", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	const pageLog: string[] = [];
	let port: number;
	let project: string;
	let env: Record<string, string>;
	let browser: Browser;
	let context: BrowserContext;

	const temp = (prefix: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	};
	const appUrl = () => `http://127.0.0.1:${port}/`;
	const say = async (line: string) =>
		(await promisify(execFile)(process.execPath, [cli, "say", line], { env: { ...process.env, ...env } })).stdout;
	/** Has Otto raise a Needs you with `line`, and gives its ID. */
	const raise = async (line: string) => {
		await say(line);
		const id = /^([0-9a-f]{8}): /gm;
		return [...(await say("/needs")).matchAll(id)].at(-1)?.[1] ?? "";
	};
	const inProject = (path: string) => join(project, path);
	const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
	const open = async (path = "") => {
		const page = await context.newPage();
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		page.on("pageerror", (error) => pageLog.push(`pageerror: ${error.message}`));
		await page.goto(`${appUrl()}${path}`);
		await eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));
		return page;
	};
	/** The controls on the line of the Needs you `id`. */
	const controls = (page: Page, id: string) =>
		page
			.locator("#log .line.otto")
			.filter({ hasText: `[Needs you ${id}:` })
			.locator(".controls");
	const stateIs = (page: Page, id: string, state: string, status: string | RegExp) =>
		eventually(async () => {
			expect(await controls(page, id).getAttribute("data-state")).toBe(state);
			expect(await controls(page, id).locator(".state").textContent()).toMatch(status);
		});
	/** The lines `/answer <id> …` in the Conversation, and Otto's replies that recorded one. */
	const answersTo = async (page: Page, id: string) => {
		const lines = await page.locator("#log .line > .text").allTextContents();
		return {
			said: lines.filter((line) => line.startsWith(`/answer ${id} `)).length,
			recorded: lines.filter((line) => line.startsWith(`Answered Needs you ${id} `)).length,
		};
	};

	beforeAll(async () => {
		port = await freePort();
		project = temp("otto-project-");
		env = { OTTO_HOME: temp("otto-"), OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", temp("otto-e2e-state-"));
		const host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		const bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: project });
		children.push(bridge);
		await bridge.until("linked to Otto");
		browser = await chromium.launch();
	});
	beforeEach(async () => {
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
			process.stderr.write(`\n----- page console -----\n${pageLog.join("\n")}\n----- end of page console -----\n`);
		});
		await context?.close();
		context = await browser.newContext({ viewport: { width: 360, height: 640 } });
	});
	afterAll(async () => {
		await browser?.close();
		for (const child of children) child.kill();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("shows a gated write's whole call as text, and answers only that one: Go ahead runs it once, Don't never", async () => {
		const page = await open();
		// Longer than the decision's text holds, with markup and a character that would reorder the text around it.
		const content = `<img src=x onerror="document.title='run'"> \u202e ${"long ".repeat(200)}[disagree]`;
		const yes = await raise(`write yes.txt: ${content}`);
		const no = await raise("write no.txt: [disagree]");
		expect(no).not.toBe(yes);
		await stateIs(page, yes, "pending", /^$/);
		await stateIs(page, no, "pending", /^$/);

		const args = await controls(page, yes).locator(".args").textContent();
		expect(args).toContain('<img src=x onerror=\\"');
		expect(args).toContain("\\u202e");
		expect(JSON.parse(args ?? "")).toEqual({ path: "yes.txt", content });
		expect(await controls(page, yes).locator("img").count()).toBe(0);
		expect(await controls(page, yes).locator(".decision").textContent()).toBe("Let Otto run write with exactly:");
		expect(await controls(page, yes).locator("button:visible").allTextContents()).toEqual(["Go ahead", "Don't"]);
		// The line's own preview of the call shows that character too.
		const preview = page.locator("#log .line.otto").filter({ hasText: `[Needs you ${yes}:` });
		expect(await preview.locator(".text").textContent()).toContain("\\u202e");
		expect(await preview.evaluate((node) => node.outerHTML.includes("\u202e"))).toBe(false);
		// Each pane of arguments, a keyboard stop, is named by its own decision.
		for (const [id, path] of [
			[yes, "yes.txt"],
			[no, "no.txt"],
		] as const) {
			const pane = controls(page, id).getByRole("region", {
				name: /^The whole arguments of write: Let Otto run write with /,
			});
			expect(await pane.getAttribute("tabindex")).toBe("0");
			expect(await pane.getAttribute("aria-label")).toContain(path);
		}
		// Nothing is wider than the phone.
		expect(await page.evaluate(() => document.querySelector("main")?.scrollWidth)).toBeLessThanOrEqual(360);

		await controls(page, no)
			.getByRole("button", { name: /^Don't: Let Otto run write/ })
			.click();
		await stateIs(page, no, "answered", "Answered: “don't”.");
		expect(await controls(page, no).locator("button").count()).toBe(0);
		await stateIs(page, yes, "pending", /^$/);

		await controls(page, yes)
			.getByRole("button", { name: /^Go ahead: Let Otto run write/ })
			.click();
		await stateIs(page, yes, "answered", "Answered: “go ahead”.");
		// Otto makes the call again, streamed at the scripted model's 10 tokens a second.
		await vi.waitFor(() => expect(readFileSync(inProject("yes.txt"), "utf8")).toBe(content), 90_000);
		rmSync(inProject("yes.txt"));

		// Loaded again, the lines show the answers, with no controls, and nothing is sent again.
		await page.reload();
		await stateIs(page, yes, "already_answered", "Already answered: “go ahead”.");
		await stateIs(page, no, "already_answered", "Already answered: “don't”.");
		expect(await page.locator(".controls button").count()).toBe(0);
		expect(await answersTo(page, yes)).toEqual({ said: 1, recorded: 1 });
		expect(existsSync(inProject("yes.txt"))).toBe(false);
		expect(existsSync(inProject("no.txt"))).toBe(false);
		expect(await page.title()).toBe("Otto");
	}, 180_000);

	it("answers a question by keyboard alone, in the owner's own words, and tells a screen reader", async () => {
		const id = await raise("unsure PR 21");
		const other = await raise("unsure PR 22");
		// Where its notification's tap opens the app: the controls have the focus, and Tab goes through them.
		const page = await open(`?needs-you=${id}`);
		await eventually(async () =>
			expect(await controls(page, id).evaluate((node) => node === document.activeElement)).toBe(true),
		);
		const decision = "What to do about PR 21?";
		expect(await controls(page, id).ariaSnapshot()).toContain(`group "Needs you: ${decision}"`);
		const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
		const names = [];
		for (let i = 0; i < 3; i++) {
			await page.keyboard.press("Tab");
			names.push(await focused());
		}
		expect(names).toEqual([
			`Merge PR 21: ${decision}`,
			`Wait on PR 21: ${decision}`,
			`Answer in your own words: ${decision}`,
		]);
		// Typed words and the focus stay while the Conversation moves on.
		await page.keyboard.type("only after ");
		await say("something else");
		await eventually(async () => expect(await page.locator("#log").textContent()).toContain('heard "something else"'));
		await page.keyboard.type("<b>Monday</b>");
		await page.keyboard.press("Tab");
		expect(await focused()).toBe(`Send your own words: ${decision}`);
		await page.keyboard.press("Enter");
		await stateIs(page, id, "answered", "Answered: “only after <b>Monday</b>”.");
		expect(await page.getByRole("status").filter({ hasText: "Answered: “only after" }).textContent()).toBe(
			`Answered: “only after <b>Monday</b>”. Needs you: ${decision}`,
		);
		// The controls are gone; the focus stays on the line, not lost to the page.
		expect(await controls(page, id).evaluate((node) => node === document.activeElement)).toBe(true);

		// The other is still open, until it is answered elsewhere.
		await stateIs(page, other, "pending", /^$/);
		await say(`/answer ${other} 2`);
		await stateIs(page, other, "already_answered", "Already answered: “Wait on PR 22”.");
	}, 60_000);

	it("shows an answer on its way, then not confirmed when the link drops, and trying again records nothing twice", async () => {
		const id = await raise("unsure PR 23");
		let losing = false;
		let sent = 0;
		let socket: WebSocketRoute | undefined;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			socket = ws;
			const server = ws.connectToServer();
			ws.onMessage((message) => {
				if (String(message).includes('"requestId"')) sent += 1;
				server.send(message);
			});
			server.onMessage((message) => {
				if (!losing) ws.send(message);
			});
		});
		const page = await open();
		await stateIs(page, id, "pending", /^$/);
		losing = true;
		const merge = controls(page, id).getByRole("button", { name: /^Merge PR 23: / });
		await merge.click();
		await stateIs(page, id, "sending", "Sending “Merge PR 23”…");
		expect(await merge.getAttribute("aria-disabled")).toBe("true");
		// Another tap, on it or on another option, sends nothing.
		await merge.click({ force: true });
		await controls(page, id)
			.getByRole("button", { name: /^Wait on PR 23: / })
			.click({ force: true });
		await sleep(300);
		expect(sent).toBe(1);
		// Otto recorded it, but the phone never heard.
		await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));

		// The link drops, and stays down a while: not known, so not shown as answered.
		await context.unrouteAll();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await socket?.close();
		await stateIs(page, id, "unconfirmed", /^Not confirmed: the link to Otto dropped/);
		expect(await page.locator("#answered").textContent()).toMatch(
			/^Not confirmed: .* Needs you: What to do about PR 23\?$/,
		);
		expect(
			await controls(page, id)
				.getByRole("button", { name: /^Try again: / })
				.isVisible(),
		).toBe(true);

		// Linked again, Otto's word settles it. Nothing was recorded or sent twice.
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await stateIs(page, id, "already_answered", "Already answered: “Merge PR 23”.");
		expect(await controls(page, id).locator("button").count()).toBe(0);
		expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 });
	}, 60_000);

	it("sends an unconfirmed answer again when Otto never got it", async () => {
		const id = await raise("unsure PR 24");
		let socket: WebSocketRoute | undefined;
		let swallow = true;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			socket = ws;
			const server = ws.connectToServer();
			ws.onMessage((message) => {
				if (!(swallow && String(message).includes('"requestId"'))) server.send(message);
			});
			server.onMessage((message) => ws.send(message));
		});
		const page = await open();
		await controls(page, id)
			.getByRole("button", { name: /^Wait on PR 24: / })
			.click();
		await stateIs(page, id, "sending", /^Sending/);
		swallow = false;
		await socket?.close();
		await eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));
		await stateIs(page, id, "unconfirmed", /^Not confirmed/);
		await controls(page, id)
			.getByRole("button", { name: /^Try again: / })
			.click();
		await stateIs(page, id, "answered", "Answered: “Wait on PR 24”.");
		await eventually(async () => expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 }));
	}, 60_000);

	it("says not confirmed when the link drops after the item left the open list, but before Otto's word on the answer", async () => {
		const id = await raise("unsure PR 26");
		let losing = false;
		let lostResult = false;
		let removed = false;
		let socket: WebSocketRoute | undefined;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			socket = ws;
			const server = ws.connectToServer();
			ws.onMessage((message) => server.send(message));
			// The item's removal passes, but not the answer's result, nor that Otto recorded it: that line comes in the
			// removal's own frame, so its words are replaced there by as many others (the frame holds lengths).
			server.onMessage((message) => {
				const bytes = Buffer.from(message as Buffer);
				if (losing && bytes.includes('{"result":"answered"')) {
					lostResult = true;
					return;
				}
				const at = losing ? bytes.indexOf("Answered Needs you") : -1;
				if (at >= 0) {
					bytes.write("Something else was", at);
					removed = true;
				}
				ws.send(bytes);
			});
		});
		const page = await open();
		losing = true;
		await controls(page, id)
			.getByRole("button", { name: /^Merge PR 26: / })
			.click();
		await eventually(() => expect({ lostResult, removed }).toEqual({ lostResult: true, removed: true }));
		await eventually(async () =>
			expect(await page.locator("#log").textContent()).toContain(`Something else was ${id}`),
		);
		await stateIs(page, id, "sending", /^Sending/);
		await context.unrouteAll();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await socket?.close();
		await stateIs(page, id, "unconfirmed", /^Not confirmed: the link to Otto dropped/);
		expect(
			await controls(page, id)
				.getByRole("button", { name: /^Try again: / })
				.isVisible(),
		).toBe(true);
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await stateIs(page, id, "already_answered", "Already answered: “Merge PR 26”.");
		expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 });
	}, 60_000);

	it("shows the characters that would reorder a question's text wherever its text is", async () => {
		const id = await raise("unsure PR \u202e27\u2066");
		const page = await open();
		await stateIs(page, id, "pending", /^$/);
		const shown = "PR \\u202e27\\u2066";
		expect(await controls(page, id).locator(".decision").textContent()).toBe(`What to do about ${shown}?`);
		expect(await controls(page, id).locator(".choice").allTextContents()).toEqual([
			`Merge ${shown}`,
			`Wait on ${shown}`,
		]);
		const line = page.locator("#log .line.otto").filter({ hasText: `[Needs you ${id}:` });
		expect(await line.locator(".text").textContent()).toContain(`I lean to waiting on ${shown}: its tests`);
		expect(await line.evaluate((node) => /[\u202e\u2066]/.test(node.outerHTML))).toBe(false);
		await controls(page, id).getByRole("button", { name: /^Wait/ }).click();
		await stateIs(page, id, "answered", `Answered: “Wait on ${shown}”.`);
	}, 60_000);

	it("lands with an answer button in view when the controls are taller than the view, on the line or, older, above", async () => {
		const id = await raise(`weigh Merge PR 25? ${"It moves the storage of every ticket. ".repeat(12)}`);
		await context.close();
		context = await browser.newContext({ viewport: { width: 320, height: 400 } });
		/** Whether the controls in `within` are taller than its scrolled view, and which of its choices are wholly in view. */
		const seen = (page: Page, view: string) =>
			page.evaluate((view) => {
				const box = document.querySelector(view)?.getBoundingClientRect();
				const block = document.activeElement;
				if (box === undefined || !block?.matches(`${view} .controls`)) return undefined;
				const inView = [...block.querySelectorAll(".choice")].filter((node) => {
					const { top, bottom } = node.getBoundingClientRect();
					return top >= box.top && bottom <= box.bottom && bottom <= innerHeight;
				});
				return {
					taller: block.getBoundingClientRect().height > box.height,
					inView: inView.map((node) => node.textContent),
				};
			}, view);
		const all = { taller: true, inView: ["Merge", "Wait"] };
		const near = await open(`?needs-you=${id}`);
		await eventually(async () => expect(await seen(near, "main")).toEqual(all));
		// It stays there while the page settles.
		await sleep(500);
		expect(await seen(near, "main")).toEqual(all);
		await near.close();

		// Each is two lines of the Conversation, which shows the newest 50 entries.
		for (let i = 0; i < 52; i++) await say("/needs");
		const page = await open(`?needs-you=${id}`);
		await eventually(async () => expect(await seen(page, "#opened-controls")).toEqual(all));
		expect(await page.locator("#opened").textContent()).toBe(
			`Needs you ${id} is still open, but older than the lines shown here. Answer it below.`,
		);
		expect(await controls(page, id).count()).toBe(0);
		const landed = page.locator("#opened-controls .controls");
		expect(await landed.textContent()).toContain("I lean to waiting.");
		await landed.getByRole("button", { name: /^Merge: / }).click();
		await eventually(async () => expect(await landed.locator(".state").textContent()).toBe("Answered: “Merge”."));
		expect(await landed.locator("button").count()).toBe(0);
		expect(await say("/needs")).toBe("No Needs you is open.\n");
	}, 120_000);

	it("keeps an older item's confirmation, seen on reconnecting, once Otto's reply is older than the lines shown", async () => {
		const id = await raise("unsure PR 28");
		// Each is two lines of the Conversation, which shows the newest 50 entries.
		const fill = async () => {
			for (let i = 0; i < 52; i++) await say("/needs");
		};
		await fill();
		let losing = true;
		let lost = false;
		let socket: WebSocketRoute | undefined;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			socket = ws;
			const server = ws.connectToServer();
			ws.onMessage((message) => server.send(message));
			// From the answer's result on, nothing reaches the phone; nor does the reply, which may come before it.
			server.onMessage((message) => {
				const frame = String(message);
				lost ||= losing && (frame.includes('{"result":"answered"') || frame.includes("Answered Needs you"));
				if (!(losing && lost)) ws.send(message);
			});
		});
		const page = await open(`?needs-you=${id}`);
		const landed = page.locator("#opened-controls .controls");
		const landedIs = (state: string, status: string | RegExp) =>
			eventually(async () => {
				expect(await landed.getAttribute("data-state")).toBe(state);
				expect(await landed.locator(".state").textContent()).toMatch(status);
			});
		await landedIs("pending", /^$/);
		await landed.getByRole("button", { name: /^Merge PR 28: / }).click();
		await eventually(() => expect(lost).toBe(true));
		// The link stays down a while.
		await context.unrouteAll();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await socket?.close();
		await landedIs("unconfirmed", /^Not confirmed: /);
		// Linked again, Otto's reply confirms it.
		losing = false;
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await landedIs("already_answered", "Already answered: “Merge PR 28”.");
		expect(await landed.locator("button").count()).toBe(0);
		// Lines said elsewhere push the reply out of the ones shown: the confirmation stays, and no control comes back.
		await fill();
		await eventually(async () => expect(await answersTo(page, id)).toEqual({ said: 0, recorded: 0 }));
		await landedIs("already_answered", "Already answered: “Merge PR 28”.");
		expect(await landed.locator("button").count()).toBe(0);
	}, 180_000);

	describe("picking one from the composer", () => {
		const picker = (page: Page) => page.getByRole("dialog", { name: "Answer a Needs you" });
		const entries = (page: Page) => picker(page).getByRole("listitem").getByRole("button");
		const composer = (page: Page) => page.getByRole("textbox", { name: "Say to Otto" });
		const isFocused = (locator: ReturnType<Page["locator"]>) =>
			eventually(async () => expect(await locator.evaluate((node) => node === document.activeElement)).toBe(true));
		const pickedIs = (page: Page, state: string, status: string) =>
			eventually(async () => {
				const picked = picker(page).locator(".controls");
				expect(await picked.getAttribute("data-state")).toBe(state);
				expect(await picked.locator(".state").textContent()).toBe(status);
			});
		const NOTHING = "There is nothing to answer: no Needs you is open.";

		it("lists every open one, oldest first, and answers only the one picked", async () => {
			const page = await open();
			const answerOne = page.getByRole("button", { name: /^Answer a Needs you \(/ });
			expect(await answerOne.count()).toBe(0);
			const gated = await raise("write picked.txt: [disagree]");
			const first = await raise("unsure PR 31");
			const second = await raise("unsure PR 35");
			await eventually(async () => expect(await answerOne.textContent()).toBe("Answer a Needs you (3)"));
			// On a short screen it is beside the text, not a row that takes the Conversation's height; its name stays.
			await page.setViewportSize({ width: 320, height: 400 });
			await page.waitForSelector("body[data-short]");
			const beside = await answerOne.boundingBox();
			const text = await composer(page).boundingBox();
			expect((beside?.x ?? 999) + (beside?.width ?? 999)).toBeLessThanOrEqual(text?.x ?? 0);
			expect(text?.width).toBeGreaterThan(90);
			await page.setViewportSize({ width: 360, height: 640 });
			await answerOne.click();
			await eventually(async () => expect(await entries(page).count()).toBe(3));
			// Two alike are told apart.
			const shown = await entries(page).allTextContents();
			expect(shown[0]).toMatch(new RegExp(`^Let Otto run write with .*Gated call: write · asked .* ago · ${gated}$`));
			expect(shown[1]).toMatch(new RegExp(`^What to do about PR 31\\?Question · asked .* ago · ${first}$`));
			expect(shown[2]).toMatch(new RegExp(`^What to do about PR 35\\?Question · asked .* ago · ${second}$`));
			// The dialog is within the phone's screen.
			const box = await picker(page).boundingBox();
			expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 999) <= 360).toBe(true);
			expect((box?.y ?? -1) >= 0 && (box?.y ?? 0) + (box?.height ?? 999) <= 640).toBe(true);

			await entries(page).nth(0).click();
			const picked = picker(page).locator(".controls");
			expect(JSON.parse((await picked.locator(".args").textContent()) ?? "")).toEqual({
				path: "picked.txt",
				content: "[disagree]",
			});
			expect(await picked.locator("button:visible").allTextContents()).toEqual(["Go ahead", "Don't"]);
			await picked.getByRole("button", { name: /^Don't: / }).click();
			await pickedIs(page, "answered", "Answered: “don't”.");
			await picker(page).getByRole("button", { name: "Back to the list" }).click();
			await eventually(async () => expect(await entries(page).count()).toBe(2));

			// Answered elsewhere: from the list it leaves, and picked it says so, with nothing left to press.
			await say(`/answer ${first} 1`);
			await eventually(async () => expect(await entries(page).allTextContents()).toHaveLength(1));
			await entries(page).nth(0).click();
			await say(`/answer ${second} 2`);
			await pickedIs(page, "already_answered", "Already answered: “Wait on PR 35”.");
			expect(await picked.locator("button").count()).toBe(0);
			await picker(page).getByRole("button", { name: "Back to the list" }).click();
			await eventually(async () => expect(await picker(page).textContent()).toContain(NOTHING));
			await picker(page).getByRole("button", { name: "Close" }).click();
			await isFocused(composer(page));
			expect(await answerOne.count()).toBe(0);
			for (const id of [gated, first, second]) expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 });
			expect(existsSync(inProject("picked.txt"))).toBe(false);
		}, 90_000);

		it("leaves room for the text on a short, narrow screen whatever the font, with every button named and in reach", async () => {
			const page = await open();
			await page.setViewportSize({ width: 320, height: 400 });
			const id = await raise("unsure PR 36");
			try {
				const attach = page.getByRole("button", { name: "Attach a PNG or JPEG image", exact: true });
				const answerOne = page.getByRole("button", { name: "Answer a Needs you (1)", exact: true });
				const send = page.getByRole("button", { name: "Send", exact: true });
				await eventually(async () => expect(await answerOne.isVisible()).toBe(true));
				await page.waitForSelector("body[data-short]");
				const row = { answerOne, attach, text: composer(page), send };
				/** Checks the row in the font as it is, and gives the text's width. */
				const laidOut = async (font: string) => {
					let right = 0;
					let width = 0;
					for (const [name, part] of Object.entries(row)) {
						const box = await part.boundingBox();
						if (box === null) throw new Error(`${name} isn't shown`);
						// One row, in this order, none over another, all on the screen.
						expect(box.x, `${name}, ${font}`).toBeGreaterThanOrEqual(right);
						right = box.x + box.width;
						expect(box.y + box.height, `${name}, ${font}`).toBeGreaterThan(340);
						expect(box.y + box.height, `${name}, ${font}`).toBeLessThanOrEqual(400);
						if (name === "text") {
							width = box.width;
							continue;
						}
						// A finger's worth, and its label within it.
						expect(box.width, `${name}, ${font}`).toBeGreaterThanOrEqual(44);
						expect(box.height, `${name}, ${font}`).toBeGreaterThanOrEqual(44);
						const spills = await part.evaluate((node) => node.scrollWidth > node.clientWidth);
						expect(spills, `${name}'s label spills, ${font}`).toBe(false);
					}
					expect(right).toBeLessThanOrEqual(320);
					expect(width, font).toBeGreaterThan(90);
					return width;
				};
				const width = await laidOut("this system's font");
				// Another system's font is wider: the letters take more room, the text keeps its own.
				for (const button of [answerOne, attach, send]) {
					await button.evaluate((node) => {
						node.style.letterSpacing = "0.1em";
					});
				}
				expect(await laidOut("a wider font")).toBe(width);

				// By keyboard: each in turn, and each does its own.
				await answerOne.focus();
				await page.keyboard.press("Enter");
				await eventually(async () => expect(await entries(page).count()).toBe(1));
				await page.keyboard.press("Escape");
				await isFocused(composer(page));
				await answerOne.focus();
				await page.keyboard.press("Tab");
				await isFocused(attach);
				const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Enter")]);
				expect(chooser.isMultiple()).toBe(false);
				await page.keyboard.press("Tab");
				await isFocused(composer(page));
				await page.keyboard.type("on a short screen");
				await page.keyboard.press("Tab");
				await isFocused(send);
				await page.keyboard.press("Enter");
				await eventually(async () =>
					expect(await page.locator("#log .line").last().textContent()).toContain('heard "on a short screen"'),
				);
			} finally {
				await say(`/answer ${id} 2`);
			}
		}, 60_000);

		it("suggests /answer after a slash, and works by keyboard alone, with roles and names", async () => {
			const page = await open();
			const options = page.getByRole("listbox", { name: "Commands" }).getByRole("option");
			await composer(page).focus();
			await page.keyboard.type("/");
			await eventually(async () =>
				expect(await options.allTextContents()).toEqual([
					"/answer Pick an open Needs you and answer it",
					"/needs List the open Needs you items",
				]),
			);
			const active = () =>
				page.evaluate(() => {
					const id = document.activeElement?.getAttribute("aria-activedescendant");
					const option = id ? document.getElementById(id) : null;
					return option?.ariaSelected === "true" ? option.querySelector(".command")?.textContent : undefined;
				});
			expect(await active()).toBe("/answer");
			await page.keyboard.press("ArrowDown");
			expect(await active()).toBe("/needs");
			expect(await page.locator("#suggested").textContent()).toContain("2 commands suggested");
			// Escape closes it, leaving the text and the focus.
			await page.keyboard.press("Escape");
			expect(await options.count()).toBe(0);
			expect(await composer(page).inputValue()).toBe("/");
			await isFocused(composer(page));

			// Chosen, it opens the picker and sends nothing.
			const lines = await page.locator("#log .line").count();
			await page.keyboard.type("an");
			await page.keyboard.press("Enter");
			await eventually(async () => expect(await picker(page).textContent()).toContain(NOTHING));
			await isFocused(picker(page).getByRole("button", { name: "Close" }));
			await page.keyboard.press("Escape");
			await isFocused(composer(page));
			expect(await composer(page).inputValue()).toBe("");
			expect(await page.locator("#log .line").count()).toBe(lines);

			const one = await raise("unsure PR 32");
			const two = await raise("unsure PR 33");
			await page.keyboard.type("/answer");
			await page.keyboard.press("Enter");
			await eventually(async () => expect(await entries(page).count()).toBe(2));
			await isFocused(entries(page).nth(0));
			const tree = await picker(page).ariaSnapshot();
			expect(tree).toContain('dialog "Answer a Needs you"');
			expect(tree).toContain('list "Open Needs you items, oldest first"');
			expect(tree).toMatch(/button "What to do about PR 32\? ?Question · asked/);
			await page.keyboard.press("ArrowDown");
			await isFocused(entries(page).nth(1));
			await page.keyboard.press("Enter");
			await isFocused(picker(page).getByRole("group", { name: "Needs you: What to do about PR 33?" }));
			for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
			await page.keyboard.type("after lunch");
			await page.keyboard.press("Enter");
			await pickedIs(page, "answered", "Answered: “after lunch”.");
			expect(await page.locator("#picker-answered").textContent()).toBe(
				"Answered: “after lunch”. Needs you: What to do about PR 33?",
			);
			await page.keyboard.press("Escape");
			await isFocused(composer(page));

			// A whole line is still sent as typed.
			await page.keyboard.type(`/answer ${one} 1`);
			expect(await options.count()).toBe(0);
			await page.keyboard.press("Enter");
			await stateIs(page, one, "already_answered", "Already answered: “Merge PR 32”.");
			for (const id of [one, two]) expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 });
		}, 90_000);

		it("shows the whole of two long decisions that differ only at their ends", async () => {
			const alike = `Merge the change that ${"moves the storage of every ticket and ".repeat(6)}closes`;
			await raise(`weigh ${alike} PR 41?`);
			await raise(`weigh ${alike} PR 42?`);
			const page = await open();
			await page.getByRole("button", { name: "Answer a Needs you (2)" }).click();
			await eventually(async () => expect(await entries(page).count()).toBe(2));
			// It opens at its top, whatever the first entry's height.
			expect(await picker(page).evaluate((node) => node.scrollTop)).toBe(0);
			/** The line a decision's last words are on, and whether they are what is seen there. */
			const endOf = (nth: number) =>
				entries(page)
					.nth(nth)
					.locator(".decision")
					.evaluate((node) => {
						const words = node.firstChild as Text;
						const end = document.createRange();
						end.setStart(words, words.length - "PR 41?".length);
						end.setEnd(words, words.length);
						node.scrollIntoView({ block: "end" });
						const at = end.getBoundingClientRect();
						const line =
							(at.bottom - node.getBoundingClientRect().top) / Number.parseFloat(getComputedStyle(node).lineHeight);
						const seen = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2) === node;
						return { text: end.toString(), afterFourth: line > 4.5, seen };
					});
			expect(await endOf(0)).toEqual({ text: "PR 41?", afterFourth: true, seen: true });
			expect(await endOf(1)).toEqual({ text: "PR 42?", afterFourth: true, seen: true });
			await entries(page).nth(1).click();
			await picker(page)
				.getByRole("button", { name: /^Wait: .* PR 42\?$/ })
				.click();
			await pickedIs(page, "answered", "Answered: “Wait”.");
			await say(`/answer ${/^([0-9a-f]{8}): /m.exec(await say("/needs"))?.[1]} 2`);
			expect(await say("/needs")).toBe("No Needs you is open.\n");
		}, 120_000);

		it("closes the suggestions when the focus leaves the composer, and suggests again when it is back", async () => {
			const page = await open();
			const options = page.getByRole("listbox", { name: "Commands" }).getByRole("option");
			await composer(page).focus();
			await page.keyboard.type("/");
			await eventually(async () => expect(await options.count()).toBe(2));
			await page.keyboard.press("Tab");
			await isFocused(page.getByRole("button", { name: "Send", exact: true }));
			expect(await options.count()).toBe(0);
			expect(await page.locator("#suggestions").isVisible()).toBe(false);
			await page.keyboard.press("Shift+Tab");
			await isFocused(composer(page));
			expect(await options.count()).toBe(2);
			// A tap on one still takes it.
			await options.first().click();
			await eventually(async () => expect(await picker(page).textContent()).toContain(NOTHING));
		}, 60_000);

		it.skipIf(!existsSync(webkit.executablePath()))(
			"keeps the picker's named list in WebKit",
			async () => {
				const id = await raise("unsure PR 43");
				const safari = await webkit.launch();
				try {
					const page = await safari.newPage({ viewport: { width: 360, height: 640 } });
					await page.goto(appUrl());
					await page.getByRole("button", { name: "Answer a Needs you (1)" }).click();
					await eventually(async () => expect(await entries(page).count()).toBe(1));
					// WebKit's own word on it, over its inspector: Playwright's `ariaSnapshot` works roles out itself, so it would
					// say "list" even where WebKit drops it. Playwright has no public way there.
					type Session = { send: <T>(method: string, params?: object) => Promise<T> };
					type Internals = { _connection: { toImpl: (page: Page) => { delegate: { _session: Session } } } };
					const { _session } = (page as unknown as Internals)._connection.toImpl(page).delegate;
					const { root } = await _session.send<{ root: { nodeId: number } }>("DOM.getDocument");
					const { nodeId } = await _session.send<{ nodeId: number }>("DOM.querySelector", {
						nodeId: root.nodeId,
						selector: "#picker-list",
					});
					const { properties } = await _session.send<{ properties: { role: string; label: string } }>(
						"DOM.getAccessibilityPropertiesForNode",
						{ nodeId },
					);
					expect(properties).toMatchObject({ role: "list", label: "Open Needs you items, oldest first" });
				} finally {
					await safari.close();
					await say(`/answer ${id} 2`);
				}
			},
			60_000,
		);

		it("shows an answer from the picker as not confirmed when the link drops", async () => {
			const id = await raise("unsure PR 34");
			let losing = false;
			let socket: WebSocketRoute | undefined;
			await context.routeWebSocket(/\/chord$/, (ws) => {
				socket = ws;
				const server = ws.connectToServer();
				ws.onMessage((message) => server.send(message));
				server.onMessage((message) => {
					if (!losing) ws.send(message);
				});
			});
			const page = await open();
			await page.getByRole("button", { name: "Answer a Needs you (1)" }).click();
			await entries(page).nth(0).click();
			losing = true;
			await picker(page)
				.getByRole("button", { name: /^Merge PR 34: / })
				.click();
			await pickedIs(page, "sending", "Sending “Merge PR 34”…");
			await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));
			await context.unrouteAll();
			await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
			await socket?.close();
			await eventually(async () =>
				expect(await picker(page).locator(".controls").getAttribute("data-state")).toBe("unconfirmed"),
			);
			await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
			await pickedIs(page, "already_answered", "Already answered: “Merge PR 34”.");
			expect(await answersTo(page, id)).toEqual({ said: 1, recorded: 1 });
		}, 60_000);
	});
});
