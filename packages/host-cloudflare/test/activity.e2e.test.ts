// The phone's Factory activity panel end to end, in a real browser at phone width: `wrangler dev` runs the real Worker,
// the real `otto link` reads the fake factory, and Chromium shows the page. The panel follows the factory's tickets, says
// when it isn't live and why, and leads from a Factory decision to Otto's line about it. The tests go on from each other.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
	ticketSummary,
} from "../../factory-bridge/test/fake-factory.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const key = (n: number) => `geut-otto-${n}-0badc0de`;
const HOSTILE = "<b>Bold</b> [title](https://evil.test) that goes on_and_on_without_a_break_".padEnd(160, "x");

describe("the phone's Factory activity panel", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	const pageLog: string[] = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let bridge: ReturnType<typeof start>;
	let browser: Browser;
	let page: Page;

	const otto = (...args: string[]) =>
		promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } });
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { modelCalls: number; chords: number };
	const eventually = async (check: () => Promise<void>, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			try {
				return await check();
			} catch (error) {
				if (Date.now() > deadline) throw error;
				await sleep(100);
			}
		}
	};

	/** The factory's open tickets from now on, each `[number, status, fields]`; one that waits asks "agent_question <its attention>?", or its own words. */
	const attentionOf: Record<number, string> = { 1: "q1", 2: "q2" };
	const wordsOf: Record<number, string> = {};
	let edits = 0;
	const tickets = (...open: Array<[number, string, Record<string, unknown>?]>) => {
		edits += 1;
		const updatedAt = new Date(Date.UTC(2026, 11, 18, 10, 0, edits)).toISOString();
		const listed = open.map(([n, status, more = {}]) => {
			const asks = status === "waiting_for_user";
			const fields = {
				status,
				needsUser: asks,
				statusReason: null,
				title: `Ticket ${n}`,
				displayRef: `geut/otto#${n}`,
				sourceRef: `https://github.com/geut/otto/issues/${n}`,
				...more,
			};
			const item = attentionItem(attentionOf[n] ?? `q${n}`, "agent_question");
			const attention = asks ? [{ ...item, question: wordsOf[n] ?? item.question }] : [];
			setTicket(factory, key(n), { status, attention, updatedAt, fields });
			return ticketSummary(key(n), updatedAt, fields);
		});
		factory.listOpen(listed);
	};
	const linkBridge = async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env });
		children.push(bridge);
		await bridge.until("linked to Otto");
	};

	const panel = () => page.getByRole("dialog", { name: "Factory activity" });
	const openPanel = () => page.getByRole("button", { name: "Factory activity" }).click();
	const closePanel = () => panel().getByRole("button", { name: "Close" }).click();
	const state = () => page.locator("#activity-state").textContent();
	/** Each group shown, with the refs of its tickets. */
	const groups = () =>
		page.evaluate(() =>
			Object.fromEntries(
				[...document.querySelectorAll<HTMLElement>("#activity [data-group]")].map((group) => [
					group.dataset.group,
					[...group.querySelectorAll(".ref")].map((ref) => ref.textContent),
				]),
			),
		);
	const shows = (expected: Record<string, string[]>, timeoutMs?: number) =>
		eventually(async () => {
			expect(await groups()).toEqual(expected);
			expect(await state()).toBe("Live");
		}, timeoutMs);
	const setVisible = (visible: boolean) =>
		page.evaluate(
			(visibility) => {
				Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
				document.dispatchEvent(new Event("visibilitychange"));
			},
			visible ? "visible" : "hidden",
		);
	const up = () => eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe("up"));

	beforeAll(async () => {
		port = await freePort();
		const stateDir = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(stateDir, home);
		factory = await startFakeFactory({ port: await freePort() });
		env = {
			OTTO_HOME: home,
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
			OTTO_ROUTINE_EVERY_MS: "500",
			OTTO_RECONCILE_EVERY_MS: "2000",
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
				stateDir,
				"--show-interactive-dev-session=false",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		browser = await chromium.launch();
		page = await browser.newPage({ viewport: { width: 360, height: 640 } });
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		await page.goto(`http://127.0.0.1:${port}/`);
		await up();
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

	it("says it has no data and why, with no groups, before any view", async () => {
		await openPanel();
		await eventually(async () => expect(await state()).toBe("No data: no factory bridge is linked."));
		expect(await groups()).toEqual({});
		expect(await panel().getByRole("status").first().textContent()).toBe(await state());
	});

	it("fits the header beside Settings and the login, a finger's worth each, without making it taller", async () => {
		await closePanel();
		try {
			const reaches = ["up", "connecting", "down", "logged_out"] as const;
			for (const width of [320, 360]) {
				await page.setViewportSize({ width, height: 640 });
				// The system's font, also with wider letters, and one wider than CI's (DejaVu Sans) on any machine: 0.6em a letter.
				for (const [font, letterSpacing] of [
					["", "normal"],
					["", "0.1em"],
					['"Liberation Mono", "DejaVu Sans Mono", monospace', "0.05em"],
				] as const) {
					for (const reach of reaches) {
						for (const [unsaved, called] of [
							[false, "Otto"],
							[true, "Otto"],
							// Longer names, up to the longest: cut on their one line, they push nothing out.
							[false, "Bartholomew"],
							[true, "Bartholomew"],
							[false, "W".repeat(32)],
							[true, "W".repeat(32)],
						] as const) {
							// Laid out and measured in one go, then put back: the page draws its own state in between.
							const seen = await page.evaluate(
								({ font, letterSpacing, reach, unsaved, called }) => {
									const $ = (id: string) => document.getElementById(id) as HTMLElement;
									const header = document.querySelector("header") as HTMLElement;
									const name = document.querySelector("h1") as HTMLElement;
									const [status, login, settings, factory] = [
										$("status"),
										$("login"),
										$("settings-open"),
										$("activity-open"),
									];
									const mark = $("settings-unsaved");
									const before = {
										name: name.textContent,
										reach: document.body.dataset.reach,
										status: status.textContent,
										hidden: [status, login, mark].map((node) => node.hidden),
									};
									name.textContent = called;
									document.body.dataset.reach = reach;
									status.hidden = reach === "up";
									status.textContent = {
										up: "",
										connecting: "Linking to Otto…",
										down: "Otto can't be reached since 10:22 PM. Trying again; the Conversation is as of then.",
										logged_out: "Your login ended. Log in again to link to Otto; the Conversation is as of then.",
									}[reach];
									login.hidden = reach !== "logged_out";
									mark.hidden = !unsaved;
									const spaced = [document.body, login, settings, factory];
									document.body.style.fontFamily = font;
									for (const node of spaced) node.style.letterSpacing = letterSpacing;

									const height = () => header.getBoundingClientRect().height;
									const shown = height();
									const buttons = [login, settings, factory].filter((node) => !node.hidden);
									const boxes = buttons.map((node) => node.getBoundingClientRect());
									const sizes = [settings, factory].map((node) => {
										const box = node.getBoundingClientRect();
										const x = box.left + box.width / 2;
										return {
											id: node.id,
											finger: box.width >= 44 && box.height >= 44,
											spills: node.scrollWidth > node.clientWidth + 1,
											// Its whole height takes a tap, also where it reaches past the header.
											hit: [box.top + 0.5, box.bottom - 0.5].every((y) =>
												node.contains(document.elementFromPoint(x, y)),
											),
										};
									});
									// "not saved" ends above what the page says in the row under it: its last 2px are below its letters.
									const says = document.createRange();
									says.selectNodeContents(status);
									const under = status.hidden || reach === "connecting" ? Infinity : says.getBoundingClientRect().top;
									const clear = mark.hidden || mark.getBoundingClientRect().bottom <= under + 2;
									const nameLines = Math.round(
										name.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(name).lineHeight),
									);
									const nameEnds = name.getBoundingClientRect().right;
									const nameCut = name.scrollWidth > name.clientWidth;
									// The first word of "Linking to Otto…" shows, with room for the ellipsis after it, as wide as the font draws it.
									if (reach === "connecting") says.setEnd(status.firstChild as Text, "Linking".length);
									const ellipsis = document.createElement("span");
									ellipsis.textContent = "…";
									ellipsis.style.cssText = "position: absolute; font-size: 0.875rem";
									header.append(ellipsis);
									const dots = ellipsis.getBoundingClientRect().width;
									ellipsis.remove();
									const cue =
										reach !== "connecting" ||
										says.getBoundingClientRect().right + dots <= status.getBoundingClientRect().right + 0.1;
									const inside = boxes.every(
										({ left, right, top }) => left >= nameEnds && right <= innerWidth && top >= 0,
									);
									const apart = boxes.every((box, i) => i === 0 || box.left >= (boxes[i - 1]?.right ?? 0) - 0.01);
									const sideways = header.scrollWidth - header.clientWidth;
									factory.style.display = "none";
									const without = height();
									factory.style.display = "";

									document.body.style.fontFamily = "";
									for (const node of spaced) node.style.letterSpacing = "";
									name.textContent = before.name;
									document.body.dataset.reach = before.reach;
									status.textContent = before.status;
									for (const [i, node] of [status, login, mark].entries()) node.hidden = before.hidden[i] ?? false;
									return { taller: shown - without, nameLines, nameCut, cue, clear, inside, apart, sideways, sizes };
								},
								{ font, letterSpacing, reach, unsaved, called },
							);
							const where = `${width}px, ${font === "" ? "" : "wide font, "}letters ${letterSpacing}, ${reach}${unsaved ? ", not saved" : ""}, ${called}`;
							const fits = { finger: true, spills: false, hit: true };
							expect(seen, where).toMatchObject({
								taller: 0,
								nameLines: 1,
								...(called === "Otto" && letterSpacing === "normal" ? { nameCut: false } : {}),
								cue: true,
								clear: true,
								inside: true,
								apart: true,
								sideways: 0,
								sizes: [
									{ id: "settings-open", ...fits },
									{ id: "activity-open", ...fits },
								],
							});
						}
					}
				}
			}
		} finally {
			// The next tests go on from here, also when this one fails.
			await page.setViewportSize({ width: 360, height: 640 });
			await openPanel();
		}
	});

	it("lists every Factory decision, then what runs, is queued and is paused, with no model call", async () => {
		const { modelCalls } = await debug();
		tickets(
			[1, "waiting_for_user"],
			[2, "waiting_for_user"],
			[7, "active", { title: HOSTILE }],
			[4, "queued"],
			[5, "paused"],
		);
		await linkBridge();
		await shows({
			decisions: ["geut/otto#1", "geut/otto#2"],
			running: ["geut/otto#7"],
			queued: ["geut/otto#4"],
			paused: ["geut/otto#5"],
		});
		const running = page.locator('#activity [data-group="running"] .ticket');
		expect(await running.locator(".title").textContent()).toBe(HOSTILE);
		expect(await running.textContent()).toContain("Status: active · Stage: work");
		expect(await running.locator("b, a:not(.actions a)").count()).toBe(0);
		const link = panel().getByRole("link", { name: "Issue for geut/otto#4" });
		expect(await link.getAttribute("href")).toBe("https://github.com/geut/otto/issues/4");
		await closePanel();
		await openPanel();
		expect((await debug()).modelCalls).toBe(modelCalls);
	});

	it("fits a phone without scrolling sideways, and is used by keyboard", async () => {
		for (const [width, height] of [
			[360, 640],
			[320, 480],
		] as const) {
			await page.setViewportSize({ width, height });
			// The page takes the new height from an event of the viewport's.
			await page.waitForFunction(
				(visible) => document.documentElement.style.getPropertyValue("--visible-height") === `${visible}px`,
				height,
			);
			for (const letterSpacing of ["normal", "0.1em"]) {
				const fits = await page.evaluate((spacing) => {
					document.body.style.letterSpacing = spacing;
					const dialog = document.getElementById("activity") as HTMLElement;
					const box = dialog.getBoundingClientRect();
					return {
						sideways: dialog.scrollWidth - dialog.clientWidth,
						inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
					};
				}, letterSpacing);
				expect(fits, `${width}px, letters ${letterSpacing}`).toEqual({ sideways: 0, inside: true });
			}
		}
		await page.setViewportSize({ width: 360, height: 640 });
		await page.keyboard.press("Escape");
		// Back at the button that opened it, in a header that fits too.
		expect(await page.evaluate(() => document.activeElement?.id)).toBe("activity-open");
		expect(await page.evaluate(() => document.querySelector("header")?.scrollWidth)).toBeLessThanOrEqual(360);
		await page.evaluate(() => {
			document.body.style.letterSpacing = "";
		});
		await page.keyboard.press("Enter");
		expect(
			await panel()
				.getByRole("button", { name: "Close" })
				.evaluate((node) => node === document.activeElement),
		).toBe(true);
		await page.keyboard.press("Tab");
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(
			"Show in the Conversation for geut/otto#1",
		);
	});

	it("opens Otto's line about a decision, marked and in view", async () => {
		await panel().getByRole("button", { name: "Show in the Conversation for geut/otto#2" }).click();
		expect(await panel().isVisible()).toBe(false);
		const line = page.locator("#log .line.marked");
		expect(await line.count()).toBe(1);
		// The first view found both at once: one update tells of them.
		expect(await line.textContent()).toContain('[Ticket geut/otto#2 an agent asks a question: "agent_question q2?".]');
		expect(await line.evaluate((node) => node === document.activeElement)).toBe(true);
		const seen = await line.evaluate((node) => {
			const view = (document.querySelector("main") as HTMLElement).getBoundingClientRect();
			const box = node.getBoundingClientRect();
			return box.top < view.bottom && box.bottom > view.top;
		});
		expect(seen).toBe(true);
	});

	it("follows a ticket that moves and a decision that is resolved while it is open, and tells a screen reader", async () => {
		await openPanel();
		tickets([2, "waiting_for_user"], [7, "paused"], [4, "active"], [5, "paused"]);
		await shows({
			decisions: ["geut/otto#2"],
			running: ["geut/otto#4"],
			queued: [],
			paused: ["geut/otto#7", "geut/otto#5"],
		});
		expect(await page.locator("#activity-news").textContent()).toMatch(/geut\/otto#1: no longer open\.|3 tickets/);
	});

	it("tells a screen reader of another question on a ticket that stays where it is, and leads to its own line", async () => {
		attentionOf[2] = "again2";
		tickets([2, "waiting_for_user"], [7, "paused"], [4, "active"], [5, "paused"]);
		await eventually(async () =>
			expect(await page.locator("#activity-news").textContent()).toBe(
				"geut/otto#2 now waits on another decision. An agent asks a question: agent_question again2?",
			),
		);
		expect(await state()).toBe("Live");
		expect((await groups()).decisions).toEqual(["geut/otto#2"]);
		await panel().getByRole("button", { name: "Show in the Conversation for geut/otto#2" }).click();
		expect(await page.locator("#log .line.marked").textContent()).toContain("agent_question again2?");
		await openPanel();
		// Another one that asks the same, in the same words.
		expect(await page.locator("#activity-news").textContent()).toBe("");
		attentionOf[2] = "same2";
		wordsOf[2] = "agent_question again2?";
		tickets([2, "waiting_for_user"], [7, "paused"], [4, "active"], [5, "paused"]);
		await eventually(async () =>
			expect(await page.locator("#activity-news").textContent()).toBe(
				"geut/otto#2 now waits on another decision. An agent asks a question: agent_question again2?",
			),
		);
	});

	it("keeps Otto's own Needs you items apart, and leads to them", async () => {
		await otto("say", "unsure PR 7");
		const own = panel().getByRole("button", { name: "Otto's own questions: 1 Needs you" });
		await eventually(async () => expect(await own.isVisible()).toBe(true));
		expect((await groups()).decisions).toEqual(["geut/otto#2"]);
		await own.click();
		expect(await panel().isVisible()).toBe(false);
		const picker = page.getByRole("dialog", { name: "Answer a Needs you" });
		expect(await picker.locator("#picker-list li").count()).toBe(1);
		await picker.getByRole("button", { name: "Close" }).click();
	});

	it("holds no link while the app is in the background, and shows what is current once it is back", async () => {
		await openPanel();
		await setVisible(false);
		await eventually(async () => expect((await debug()).chords).toBe(0));
		expect(await state()).toMatch(/^Not live: /);
		tickets([2, "waiting_for_user"], [4, "paused"], [6, "active"]);
		await sleep(3_000);
		expect((await debug()).chords).toBe(0);
		await setVisible(true);
		const now = {
			decisions: ["geut/otto#2"],
			running: ["geut/otto#6"],
			queued: [],
			paused: ["geut/otto#4"],
		};
		await shows(now);
		await page.reload();
		await up();
		await openPanel();
		await shows(now);
	});

	it("says it isn't live, why and how old it is when the factory drops, then is live again", async () => {
		await factory.stop();
		await eventually(async () => expect(await state()).toMatch(/^Not live: the bridge/), 45_000);
		expect(await page.locator("#activity-age").textContent()).toMatch(
			/^Otto's last view of the factory, from .+ ago\.$/,
		);
		expect(await page.locator('#activity [data-group="queued"]').textContent()).toContain("None in the last view.");
		expect((await groups()).running).toEqual(["geut/otto#6"]);
		factory = await startFakeFactory({ port: Number(new URL(factory.url).port) });
		tickets([2, "waiting_for_user"], [8, "queued"]);
		await shows({ decisions: ["geut/otto#2"], running: [], queued: ["geut/otto#8"], paused: [] }, 45_000);
	});

	it("says a decision whose line is no longer shown is decided in the factory, with its context and link", async () => {
		await closePanel();
		// Enough of the owner's lines for Otto's about it to be older than those shown.
		for (let i = 0; i < 55; i++) {
			await page.locator("#input").fill("/needs");
			await page.locator("#send").click();
		}
		await eventually(async () => expect(await page.locator("#outbox li").count()).toBe(0), 60_000);
		await page.reload();
		await up();
		await openPanel();
		const ticket = page.locator('#activity [data-group="decisions"] .ticket');
		await eventually(async () => {
			const text = await ticket.textContent();
			for (const part of ["geut/otto#2", "Ticket 2", "agent_question again2?", "Decided in the factory."]) {
				expect(text).toContain(part);
			}
		});
		expect(await ticket.getByRole("button").count()).toBe(0);
		expect(await ticket.getByRole("link").getAttribute("href")).toBe("https://github.com/geut/otto/issues/2");
	}, 120_000);

	it("says the factory is live and has nothing open or waiting, and never that it is so once the bridge is gone", async () => {
		tickets();
		const empty = page.locator("#activity .empty");
		await eventually(async () => {
			expect(await state()).toBe("Live");
			expect(await empty.textContent()).toBe("Nothing in the factory is open or waiting on you.");
		});
		const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
		bridge.kill("SIGTERM");
		await exited;
		await eventually(async () => expect(await state()).toBe("Not live: no factory bridge is linked."));
		expect(await empty.textContent()).toBe("Nothing in the factory was open or waiting on you in the last view.");
	});
});
