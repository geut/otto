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
		expect(await controls(page, yes).locator("button:visible").allTextContents()).toEqual([
			"Go ahead",
			"Don't",
			"Dismiss",
		]);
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

	describe("dismissing one", () => {
		const DISMISSED = "Dismissed. Nothing was answered or run.";
		const dismiss = (within: ReturnType<Page["locator"]>) => within.getByRole("button", { name: /^Dismiss: / });
		/** Dismisses `ids` from the CLI, so a failed test leaves none open for the next. */
		const closeAll = (...ids: string[]) => say(`/dismiss ${ids.join(" ")}`);
		/** Dismiss's gap to the nearest answer (negative if they overlap), and its size, in CSS pixels. */
		const placed = (within: ReturnType<Page["locator"]>) =>
			within.evaluate((block) => {
				const box = (block.querySelector("button.dismiss") as HTMLElement).getBoundingClientRect();
				const gaps = [...block.querySelectorAll(".choice, .own, .send")].map((node) => {
					const each = node.getBoundingClientRect();
					const across = Math.max(each.left - box.right, box.left - each.right);
					return Math.max(across, each.top - box.bottom, box.top - each.bottom);
				});
				return { gap: Math.min(...gaps), width: box.width, height: box.height };
			});
		/** Compact, but apart from the answers and large enough to tap. */
		const isApart = async (within: ReturnType<Page["locator"]>) => {
			const { gap, width, height } = await placed(within);
			expect(gap).toBeGreaterThanOrEqual(4);
			expect(Math.min(width, height)).toBeGreaterThanOrEqual(24);
		};
		const linesWith = async (page: Page, text: string) =>
			(await page.locator("#log .line > .text").allTextContents()).filter((line) => line.startsWith(text)).length;

		it("closes a gated write on its line and a question in the picker, here and on another phone, and runs nothing", async () => {
			const gated = await raise("write dismissed.txt: [disagree]");
			const question = await raise("unsure PR 51");
			const elsewhere = await browser.newContext({ viewport: { width: 360, height: 640 } });
			try {
				const page = await open();
				const other = await elsewhere.newPage();
				await other.goto(appUrl());
				const count = (on: Page) => on.locator("#answer-count").textContent();
				for (const each of [page, other]) await eventually(async () => expect(await count(each)).toBe("(2)"));

				await isApart(controls(page, gated));
				await isApart(controls(page, question));
				await dismiss(controls(page, gated)).click();
				for (const each of [page, other]) {
					await stateIs(each, gated, "dismissed", DISMISSED);
					expect(await controls(each, gated).locator("button").count()).toBe(0);
					await eventually(async () => expect(await count(each)).toBe("(1)"));
				}

				await page.locator("#answer-one").click();
				await page.locator("#picker-list button").click();
				const picked = page.locator("#picker-item .controls");
				await isApart(picked);
				await dismiss(picked).click();
				await eventually(async () => expect(await picked.locator(".state").textContent()).toBe(DISMISSED));
				expect(await picked.locator("button").count()).toBe(0);
				expect(await page.locator("#picker-answered").textContent()).toBe(
					`${DISMISSED} Needs you: What to do about PR 51?`,
				);
				await page.locator("#picker-back").click();
				await eventually(async () => expect(await page.locator("#picker-list button").count()).toBe(0));
				await page.locator("#picker-close").click();
				for (const each of [page, other]) {
					await stateIs(each, question, "dismissed", DISMISSED);
					await eventually(async () => expect(await each.locator("#answer-one").isVisible()).toBe(false));
				}
				expect(await say("/needs")).toBe("No Needs you is open.\n");

				// Its old notification, while its line is shown and once it is older than the lines shown.
				const says = `Dismissed: Needs you ${gated} was closed without an answer. Here is the Conversation.`;
				for (const older of [false, true]) {
					if (older) for (let i = 0; i < 52; i++) await say("/needs");
					const landed = await open(`?needs-you=${gated}`);
					await eventually(async () => expect(await landed.locator("#opened").textContent()).toBe(says));
					if (older) expect(await controls(landed, gated).count()).toBe(0);
					else await stateIs(landed, gated, "dismissed", DISMISSED);
					expect(await landed.locator(".controls button").count()).toBe(0);
					// What was closed before the page opened is no news.
					expect(await landed.locator("#answered").textContent()).toBe("");
					await landed.close();
				}
				expect(existsSync(inProject("dismissed.txt"))).toBe(false);
			} finally {
				await elsewhere.close();
				await closeAll(gated, question);
			}
		}, 180_000);

		it("keeps Dismiss off the answers of a question whose decision is empty, on its line and in the picker", async () => {
			const id = await raise("ask with no decision");
			try {
				const page = await open();
				await stateIs(page, id, "pending", /^$/);
				expect(await controls(page, id).locator(".decision").textContent()).toBe("");
				await isApart(controls(page, id));
				await page.locator("#answer-one").click();
				await page.locator("#picker-list button").click();
				await isApart(page.locator("#picker-item .controls"));
				await page.locator("#picker-close").click();
				await controls(page, id).getByRole("button", { name: "Dismiss" }).click();
				await stateIs(page, id, "dismissed", DISMISSED);
			} finally {
				await closeAll(id);
			}
		}, 60_000);

		it("works by keyboard alone where a notification lands, also above the lines shown, and tells a screen reader", async () => {
			const near = await raise("unsure PR 52");
			const older = await raise("unsure PR 53");
			try {
				const press = async (page: Page, name: string, key: string) => {
					const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
					await eventually(async () => expect(await focused()).toMatch(/^Needs you: /));
					for (let i = 0; i < 6 && (await focused()) !== name; i++) await page.keyboard.press("Tab");
					expect(await focused()).toBe(name);
					await page.keyboard.press(key);
				};
				const page = await open(`?needs-you=${near}`);
				await press(page, "Dismiss: What to do about PR 52?", "Enter");
				await stateIs(page, near, "dismissed", DISMISSED);
				expect(await controls(page, near).evaluate((node) => node === document.activeElement)).toBe(true);
				expect(await page.locator("#answered").textContent()).toBe(`${DISMISSED} Needs you: What to do about PR 52?`);

				for (let i = 0; i < 52; i++) await say("/needs");
				const above = await open(`?needs-you=${older}`);
				await press(above, "Dismiss: What to do about PR 53?", "Space");
				const landed = above.locator("#opened-controls .controls");
				await eventually(async () => expect(await landed.locator(".state").textContent()).toBe(DISMISSED));
				expect(await landed.locator("button").count()).toBe(0);
				expect(await landed.evaluate((node) => node === document.activeElement)).toBe(true);
				expect(await above.locator("#opened").textContent()).toBe(
					`Needs you ${older} is older than the lines shown here.`,
				);
			} finally {
				await closeAll(near, older);
			}
		}, 120_000);

		it("sends one at a time, is not confirmed when the link drops, and trying again dismisses nothing twice", async () => {
			const id = await raise("unsure PR 54");
			try {
				let swallow = true;
				const sent: string[] = [];
				let socket: WebSocketRoute | undefined;
				await context.routeWebSocket(/\/chord$/, (ws) => {
					socket = ws;
					const server = ws.connectToServer();
					ws.onMessage((message) => {
						const requestId = /"requestId":"([^"]+)"/.exec(String(message))?.[1];
						if (requestId !== undefined) sent.push(requestId);
						if (!(swallow && requestId !== undefined)) server.send(message);
					});
					server.onMessage((message) => ws.send(message));
				});
				const page = await open();
				await dismiss(controls(page, id)).click();
				await stateIs(page, id, "dismissing", "Dismissing…");
				const buttons = controls(page, id).locator("button:visible");
				expect(await buttons.evaluateAll((all) => all.map((node) => node.ariaDisabled))).toEqual(Array(4).fill("true"));
				await dismiss(controls(page, id)).click({ force: true });
				await controls(page, id)
					.getByRole("button", { name: /^Merge PR 54: / })
					.click({ force: true });
				await sleep(300);
				expect(sent).toHaveLength(1);

				swallow = false;
				await socket?.close();
				await eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));
				await stateIs(page, id, "unconfirmed", /^Not confirmed: .* can't dismiss twice\.$/);
				await controls(page, id)
					.getByRole("button", { name: /^Try again: / })
					.click();
				await stateIs(page, id, "dismissed", DISMISSED);
				expect(sent).toHaveLength(2);
				expect(sent[1]).toBe(sent[0]);
				await eventually(async () => expect(await linesWith(page, `Dismissed Needs you ${id}`)).toBe(1));
			} finally {
				await closeAll(id);
			}
		}, 60_000);

		it("shows one Otto dismissed, whose word was lost, as not confirmed until Otto says so on reconnecting", async () => {
			const id = await raise("unsure PR 55");
			try {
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
				await stateIs(page, id, "pending", /^$/);
				losing = true;
				await dismiss(controls(page, id)).click();
				await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));
				await stateIs(page, id, "dismissing", "Dismissing…");
				await context.unrouteAll();
				await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
				await socket?.close();
				await stateIs(page, id, "unconfirmed", /^Not confirmed: the link to Otto dropped/);
				await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
				await stateIs(page, id, "dismissed", DISMISSED);
			} finally {
				await closeAll(id);
			}
		}, 60_000);

		it("shows one answered elsewhere meanwhile as already answered, with that answer", async () => {
			const id = await raise("unsure PR 56");
			try {
				let holding = false;
				const held: Array<() => void> = [];
				await context.routeWebSocket(/\/chord$/, (ws) => {
					const server = ws.connectToServer();
					ws.onMessage((message) => server.send(message));
					server.onMessage((message) => {
						if (holding) held.push(() => ws.send(message));
						else ws.send(message);
					});
				});
				const page = await open();
				await stateIs(page, id, "pending", /^$/);
				// The phone doesn't hear of the answer before it dismisses.
				holding = true;
				await say(`/answer ${id} 2`);
				await dismiss(controls(page, id)).click();
				await stateIs(page, id, "dismissing", "Dismissing…");
				holding = false;
				for (const send of held) send();
				await stateIs(page, id, "already_answered", "Already answered: “Wait on PR 56”.");
				expect(await linesWith(page, `Dismissed Needs you ${id}`)).toBe(0);
			} finally {
				await closeAll(id);
			}
		}, 60_000);

		it("shows that answer also when Otto's word was lost and its lines are older than those shown", async () => {
			const id = await raise("unsure PR 57");
			try {
				const pastTheWindow = async () => {
					for (let i = 0; i < 52; i++) await say("/needs");
				};
				await pastTheWindow();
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
				const page = await open(`?needs-you=${id}`);
				const landed = page.locator("#opened-controls .controls");
				const landedIs = (state: string, status: RegExp) =>
					eventually(async () => {
						expect(await landed.getAttribute("data-state")).toBe(state);
						expect(await landed.locator(".state").textContent()).toMatch(status);
					});
				await landedIs("pending", /^$/);
				losing = true;
				await say(`/answer ${id} 2`);
				await dismiss(landed).click();
				await landedIs("dismissing", /^Dismissing…$/);
				await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));
				await pastTheWindow();
				await context.unrouteAll();
				await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
				await socket?.close();
				await landedIs("unconfirmed", /^Not confirmed: the link to Otto dropped/);
				await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
				await landedIs("already_answered", /^Already answered: “Wait on PR 57”\.$/);
				expect(await landed.locator("button").count()).toBe(0);
				expect(await linesWith(page, `Answered Needs you ${id}`)).toBe(0);
			} finally {
				await closeAll(id);
			}
		}, 180_000);
	});

	describe("dismissing all from the picker", () => {
		const EFFECT = "They won't be answered or run, and nothing changes in Factory.";
		const picker = (page: Page) => page.getByRole("dialog", { name: "Answer a Needs you" });
		const confirmation = (page: Page) => page.getByRole("dialog", { name: "Dismiss all open Needs you items" });
		const says = (page: Page, text: string | RegExp) =>
			eventually(async () => expect(await confirmation(page).locator("#dismiss-all-text").textContent()).toMatch(text));
		const button = (within: ReturnType<Page["locator"]>, name: string) =>
			within.getByRole("button", { name, exact: true });
		const isFocused = (locator: ReturnType<Page["locator"]>) =>
			eventually(async () => expect(await locator.evaluate((node) => node === document.activeElement)).toBe(true));
		const listed = (page: Page, count: number) =>
			eventually(async () => expect(await page.locator("#picker-list button").count()).toBe(count));
		/** The Conversation's lines that dismissed `id`. */
		const dismissals = async (page: Page, id: string) =>
			(await page.locator("#log .line > .text").allTextContents()).join("\n").split(`Dismissed Needs you ${id}`)
				.length - 1;
		/** Leaves none open for the next test. */
		const closeAll = (...ids: string[]) => say(`/dismiss ${ids.join(" ")}`);
		const openPicker = async (page: Page, count: number) => {
			await page.getByRole("button", { name: `Answer a Needs you (${count})` }).click();
			await listed(page, count);
		};

		it("closes exactly those counted, by keyboard alone, here and on another phone, and cancelling changes nothing", async () => {
			const gated = await raise("write all.txt: [disagree]");
			const question = await raise("unsure PR 61");
			const ids = [gated, question];
			const elsewhere = await browser.newContext({ viewport: { width: 360, height: 640 } });
			try {
				const other = await elsewhere.newPage();
				await other.goto(appUrl());
				const page = await open();
				await eventually(async () => expect(await page.locator("#answer-count").textContent()).toBe("(2)"));
				await page.locator("#answer-one").focus();
				await page.keyboard.press("Enter");
				await listed(page, 2);
				const all = button(picker(page), "Dismiss all");
				await isFocused(page.locator("#picker-list button").first());
				await page.keyboard.press("Shift+Tab");
				await isFocused(all);

				// Escape, then Cancel.
				for (const leave of ["Escape", "Enter"]) {
					await page.keyboard.press("Enter");
					await says(page, `2 Needs you items will close. ${EFFECT}`);
					await isFocused(button(confirmation(page), "Cancel"));
					expect(
						await confirmation(page).evaluate((node) => (node as HTMLDialogElement).ariaDescribedByElements?.[0]?.id),
					).toBe("dismiss-all-text");
					await page.keyboard.press(leave);
					await isFocused(all);
					expect(await confirmation(page).count()).toBe(0);
				}
				await listed(page, 2);
				for (const id of ids) expect(await say("/needs")).toContain(id);

				await page.keyboard.press("Enter");
				await says(page, /^2 Needs you items will close/);
				const box = await confirmation(page).boundingBox();
				expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 999) <= 360).toBe(true);
				// Raised while the owner decides: not one of those.
				const later = await raise("unsure PR 62");
				ids.push(later);
				await listed(page, 3);
				await says(page, /^2 Needs you items will close/);
				await page.keyboard.press("Tab");
				await isFocused(button(confirmation(page), "Dismiss 2 items"));
				await page.keyboard.press("Enter");
				await says(page, /^Dismissed 2 Needs you items\. Nothing was answered or run\.$/);
				await isFocused(button(confirmation(page), "Close"));
				await page.keyboard.press("Enter");
				await isFocused(all);
				await listed(page, 1);
				expect(await page.locator("#picker-list").textContent()).toContain(later);
				for (const each of [page, other]) {
					for (const id of [gated, question]) {
						await stateIs(each, id, "dismissed", /^Dismissed\. Nothing was answered or run\.$/);
					}
					await stateIs(each, later, "pending", /^$/);
				}
				const stillOpen = await say("/needs");
				expect([gated, question, later].map((id) => stillOpen.includes(id))).toEqual([false, false, true]);

				// With the last one closed elsewhere, there is nothing to dismiss.
				await closeAll(later);
				await listed(page, 0);
				expect(await all.count()).toBe(0);
				await isFocused(button(picker(page), "Close"));
				expect(existsSync(inProject("all.txt"))).toBe(false);
			} finally {
				await elsewhere.close();
				await closeAll(...ids);
			}
		}, 120_000);

		it("leaves one answered elsewhere while confirming as answered, and says so", async () => {
			const answered = await raise("unsure PR 63");
			const left = await raise("unsure PR 64");
			try {
				const page = await open();
				await openPicker(page, 2);
				await button(picker(page), "Dismiss all").click();
				await says(page, /^2 Needs you items will close/);
				await button(confirmation(page), "Cancel").click();
				// A double tap doesn't confirm what it opened.
				await button(picker(page), "Dismiss all").dblclick();
				await sleep(300);
				await page.keyboard.press("Escape");
				await page.locator("#picker").evaluate((node) => (node as HTMLDialogElement).close());
				await openPicker(page, 2);
				await button(picker(page), "Dismiss all").click();
				await says(page, /^2 Needs you items will close/);
				await say(`/answer ${answered} 2`);
				// Nor does a double tap here close what it came to.
				await button(confirmation(page), "Dismiss 2 items").dblclick();
				await sleep(300);
				await says(
					page,
					/^Dismissed 1 Needs you\. Nothing was answered or run\. 1 was already answered, and left as answered\.$/,
				);
				await button(confirmation(page), "Close").click();
				await isFocused(button(picker(page), "Close"));
				await stateIs(page, answered, "already_answered", "Already answered: “Wait on PR 63”.");
				await stateIs(page, left, "dismissed", /^Dismissed/);
			} finally {
				await closeAll(answered, left);
			}
		}, 60_000);

		it.each([
			["Otto never got it", 65, "request"],
			["Otto's word on it was lost", 67, "result"],
		] as const)(
			"isn't confirmed when the link drops and %s, and trying again dismisses nothing twice",
			async (_, pr, lost) => {
				const ids = [await raise(`unsure PR ${pr}`), await raise(`unsure PR ${pr + 1}`)];
				try {
					let losing = false;
					const sent: string[] = [];
					let socket: WebSocketRoute | undefined;
					await context.routeWebSocket(/\/chord$/, (ws) => {
						socket = ws;
						const server = ws.connectToServer();
						ws.onMessage((message) => {
							const requestId = /"requestId":"([^"]+)"/.exec(String(message))?.[1];
							if (requestId !== undefined) sent.push(requestId);
							if (!(losing && lost === "request" && requestId !== undefined)) server.send(message);
						});
						server.onMessage((message) => {
							if (!(losing && lost === "result")) ws.send(message);
						});
					});
					const page = await open();
					await openPicker(page, 2);
					await button(picker(page), "Dismiss all").click();
					losing = true;
					await button(confirmation(page), "Dismiss 2 items").click();
					await says(page, /^Dismissing these 2 Needs you items…$/);
					const sending = button(confirmation(page), "Dismissing…");
					expect(await sending.getAttribute("aria-disabled")).toBe("true");
					await sending.click({ force: true });
					await sleep(300);
					expect(sent).toHaveLength(1);
					if (lost === "result") {
						await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));
					}

					losing = false;
					await socket?.close();
					await says(page, /^Not confirmed: the link to Otto dropped .* can't dismiss twice\./);
					await eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));
					await button(confirmation(page), "Try again").click();
					await says(page, /^Dismissed 2 Needs you items\. Nothing was answered or run\.$/);
					expect(sent).toHaveLength(2);
					expect(sent[1]).toBe(sent[0]);
					for (const id of ids) {
						await stateIs(page, id, "dismissed", /^Dismissed/);
						await eventually(async () => expect(await dismissals(page, id)).toBe(1));
					}
				} finally {
					await closeAll(...ids);
				}
			},
			60_000,
		);

		it.each([
			["before the link drops", 71],
			["once it says not confirmed", 73],
		] as const)(
			"keeps one Otto never confirmed to try again when its dialog is left %s",
			async (when, pr) => {
				const answered = await raise(`unsure PR ${pr}`);
				const left = await raise(`unsure PR ${pr + 1}`);
				let later: string | undefined;
				try {
					let losing = false;
					const sent: string[] = [];
					let socket: WebSocketRoute | undefined;
					await context.routeWebSocket(/\/chord$/, (ws) => {
						socket = ws;
						const server = ws.connectToServer();
						ws.onMessage((message) => {
							const requestId = /"requestId":"([^"]+)"/.exec(String(message))?.[1];
							if (requestId !== undefined) sent.push(requestId);
							server.send(message);
						});
						server.onMessage((message) => {
							if (!losing) ws.send(message);
						});
					});
					const page = await open();
					await openPicker(page, 2);
					await button(picker(page), "Dismiss all").click();
					losing = true;
					await say(`/answer ${answered} 2`);
					await button(confirmation(page), "Dismiss 2 items").click();
					await says(page, /^Dismissing/);
					await eventually(async () => expect(await say("/needs")).toBe("No Needs you is open.\n"));
					const drop = async () => {
						losing = false;
						await socket?.close();
					};
					if (when === "before the link drops") {
						await page.keyboard.press("Escape");
						await drop();
						await eventually(async () =>
							expect(await page.locator("#picker-answered").textContent()).toMatch(/^Not confirmed: /),
						);
					} else {
						await drop();
						await says(page, /^Not confirmed: /);
						await button(confirmation(page), "Close").click();
					}

					// Linked again, nothing is open any more: it is still there to try again, from the composer too.
					const all = button(picker(page), "Dismiss all");
					const kept = button(picker(page), "Not confirmed: dismissing 2 items");
					await listed(page, 0);
					await isFocused(kept);
					expect(await all.count()).toBe(0);

					// With another open, "Dismiss all" is about that one, and the one not confirmed stays beside it.
					later = await raise(`unsure PR ${pr + 10}`);
					await listed(page, 1);
					await all.click();
					await says(page, /^1 Needs you will close\./);
					await button(confirmation(page), "Cancel").click();
					await isFocused(all);
					expect(await kept.isVisible()).toBe(true);
					await closeAll(later);
					await listed(page, 0);
					await isFocused(kept);
					expect(await all.count()).toBe(0);
					await page.keyboard.press("Escape");
					const unconfirmed = page.getByRole("button", { name: "Answer a Needs you (0) · not confirmed" });
					// Its longer label stays within it on a short, narrow screen too, also in a wider font, with room for the text.
					await page.setViewportSize({ width: 320, height: 400 });
					await page.waitForSelector("body[data-short]");
					for (const letterSpacing of ["normal", "0.1em"]) {
						const spills = await unconfirmed.evaluate((node, spacing) => {
							node.style.letterSpacing = spacing;
							return node.scrollWidth > node.clientWidth;
						}, letterSpacing);
						expect(spills, `letters ${letterSpacing}`).toBe(false);
						expect((await page.getByLabel("Say to Otto").boundingBox())?.width).toBeGreaterThan(90);
					}
					await page.setViewportSize({ width: 360, height: 640 });
					await unconfirmed.click();
					expect(await all.count()).toBe(0);
					await kept.click();
					await says(page, /^Not confirmed: .* these 2 Needs you items\./);
					await button(confirmation(page), "Try again").click();
					await says(
						page,
						/^Dismissed 1 Needs you\. Nothing was answered or run\. 1 was already answered, and left as answered\.$/,
					);
					expect(sent).toHaveLength(2);
					expect(sent[1]).toBe(sent[0]);
					expect(await dismissals(page, left)).toBe(1);

					// Settled, it is gone.
					await button(confirmation(page), "Close").click();
					await isFocused(button(picker(page), "Close"));
					for (const id of ["#dismiss-all", "#dismiss-all-kept"]) {
						expect(await page.locator(id).isVisible()).toBe(false);
					}
					await page.keyboard.press("Escape");
					await eventually(async () => expect(await page.locator("#answer-one").isVisible()).toBe(false));
				} finally {
					await closeAll(answered, left, ...(later === undefined ? [] : [later]));
				}
			},
			60_000,
		);

		it("tells what came of one left on its way while another is being confirmed, in that dialog", async () => {
			const ids = [await raise("unsure PR 91"), await raise("unsure PR 92")];
			try {
				let holding = true;
				const held: Array<() => void> = [];
				await context.routeWebSocket(/\/chord$/, (ws) => {
					const server = ws.connectToServer();
					ws.onMessage((message) => server.send(message));
					// Only Otto's reply to the dismissal waits: the list goes on changing.
					server.onMessage((message) => {
						if (holding && String(message).includes('"result":"dismissed"')) held.push(() => ws.send(message));
						else ws.send(message);
					});
				});
				const page = await open();
				await openPicker(page, 2);
				await button(picker(page), "Dismiss all").click();
				await button(confirmation(page), "Dismiss 2 items").click();
				await says(page, /^Dismissing/);
				await eventually(() => expect(held).toHaveLength(1));
				await page.keyboard.press("Escape");
				await isFocused(button(picker(page), "Dismissing 2 items…"));

				ids.push(await raise("unsure PR 93"));
				await listed(page, 1);
				await button(picker(page), "Dismiss all").click();
				await says(page, /^1 Needs you will close\./);
				// By its role, so only where the open modal lets a screen reader reach.
				const told = confirmation(page).getByRole("status").filter({ hasText: "Dismissed 2 Needs you items." });
				expect(await told.count()).toBe(0);
				holding = false;
				for (const send of held) send();
				await eventually(async () =>
					expect(await told.textContent()).toBe("Dismissed 2 Needs you items. Nothing was answered or run."),
				);
				// The new confirmation is as it was, and still for its own item.
				await says(page, /^1 Needs you will close\. It won't be answered or run, and nothing changes in Factory\.$/);
				await isFocused(button(confirmation(page), "Cancel"));
				await button(confirmation(page), "Dismiss 1 item").click();
				await says(page, /^Dismissed 1 Needs you\. Nothing was answered or run\.$/);
				await button(confirmation(page), "Close").click();
				await listed(page, 0);
				expect(await page.locator("#dismiss-all-kept").isVisible()).toBe(false);
			} finally {
				await closeAll(...ids);
			}
		}, 60_000);

		it("goes on when its dialog is left while on its way, and is told where the owner is then", async () => {
			const ids = [await raise("unsure PR 69"), await raise("unsure PR 70")];
			try {
				let holding = false;
				const held: Array<() => void> = [];
				await context.routeWebSocket(/\/chord$/, (ws) => {
					const server = ws.connectToServer();
					ws.onMessage((message) => server.send(message));
					server.onMessage((message) => {
						if (holding) held.push(() => ws.send(message));
						else ws.send(message);
					});
				});
				const page = await open();
				await openPicker(page, 2);
				await button(picker(page), "Dismiss all").click();
				holding = true;
				await button(confirmation(page), "Dismiss 2 items").click();
				await says(page, /^Dismissing/);
				await page.keyboard.press("Escape");
				await isFocused(button(picker(page), "Dismissing 2 items…"));
				expect(await page.locator("#picker-list").textContent()).toContain("dismissing it");
				// Opened again, it is the same one.
				await page.keyboard.press("Enter");
				await says(page, /^Dismissing/);
				await page.keyboard.press("Escape");
				holding = false;
				for (const send of held) send();
				await eventually(async () =>
					expect(await page.locator("#picker-answered").textContent()).toBe(
						"Dismissed 2 Needs you items. Nothing was answered or run.",
					),
				);
				await listed(page, 0);
				await isFocused(button(picker(page), "Close"));
			} finally {
				await closeAll(...ids);
			}
		}, 60_000);
	});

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
			expect(await picked.locator("button:visible").allTextContents()).toEqual(["Go ahead", "Don't", "Dismiss"]);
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
			// Has Playwright take the file picker over from now on: asked for only with a key press, it can come too late.
			page.on("filechooser", () => {});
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

		it("takes what is typed right after Escape closes the picker, before the page is told it closed", async () => {
			await raise("unsure PR 37");
			const page = await open();
			await composer(page).focus();
			await page.keyboard.type("/answer");
			await page.keyboard.press("Enter");
			await isFocused(entries(page).nth(0));
			await page.keyboard.press("Enter");
			await isFocused(picker(page).getByRole("group", { name: "Needs you: What to do about PR 37?" }));
			// The caret is then in the picker, in a field that goes once Otto has the answer.
			for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
			await page.keyboard.type("after lunch");
			await page.keyboard.press("Enter");
			await pickedIs(page, "answered", "Answered: “after lunch”.");
			// The browser tells it in a task of its own, which keys can come before: here, always.
			await page.evaluate(() => {
				const hold = (event: Event) => {
					event.stopImmediatePropagation();
					document.body.dataset.heldClose = "true";
				};
				window.addEventListener("close", hold, { capture: true, once: true });
			});
			await page.keyboard.press("Escape");
			await isFocused(composer(page));
			await page.keyboard.type("and a line");
			expect(await composer(page).inputValue()).toBe("and a line");
			await eventually(async () => expect(await page.evaluate(() => document.body.dataset.heldClose)).toBe("true"));
		}, 60_000);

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
