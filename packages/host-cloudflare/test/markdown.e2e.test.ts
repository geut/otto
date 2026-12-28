// Otto's lines in the Geist Markdown font, end to end in a real browser at phone widths: `wrangler dev` serves the built
// app, a fake model streams Otto's answers word by word, and the real `otto link` runs a tool. What is drawn is compared
// as pixels: with a rule changed (the font's swaps off, say) and without. The text, what is copied and the accessibility
// tree must stay the source text. Runs in Chromium, and in WebKit (the iPhone's engine) where Playwright has it
// installed: they break lines differently, and only pixels tell where WebKit draws them.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { type FakeModels, startFakeAnthropic, startFakeOpenAI } from "./fake-models.ts";
import { cli, config, freePort, start, wranglerBin } from "./processes.ts";

const FONT = "Geist Markdown";
/** Each kind of mark on a line of its own, short enough not to wrap, then a line without any. */
const STYLED = {
	heading: "# A heading",
	bold: "some **bold** here",
	italic: "some *italic* here",
	code: "some `code` here",
	open: "- [ ] to do",
	done: "- [x] all done",
} as const;
const PLAIN = "nothing marked here";
const MARKS = [...Object.values(STYLED), PLAIN].join("\n");
/** What wraps, and what the font has no glyphs or swaps for. Without a code fence, which would turn the swaps off. */
const WIDE = [
	"# A long heading that has to wrap on a phone",
	"## A heading as wide as it is",
	"Then **a long bold passage that has to wrap over more than one line** and `some --inline code --that-wraps too` end.",
	"- one item, with `packages/host-cloudflare/test/phone.e2e.test.ts` in it",
	"1. a numbered one",
	"[a link](https://example.com/a/very/long/path/that/keeps/going/and/going?with=query)",
	"### See https://example.com/a/very/long/path/that/keeps/going/and/going?with=query",
	"| a | b |",
	"Emoji 🚀👩‍💻 **日本語の太字** العربية Привет **мир**",
].join("\n");
/**
 * What the font would misread: code fences, their backticks and what is inside taken for marks, and backticks within a
 * line that aren't a pair around code, some of them hidden.
 */
const LITERAL = {
	backticks: ["```ts", "const a = 1; // **not bold**", "# `not` a heading", "```\nafter it"],
	tildes: ["~~~", "- [x] **not** a task", "~~~\nafter it"],
	"in a list": ["1. ```ts", "   **not bold**", "   ```\nafter it"],
	"within a line": ["or ``` as well", "use `` twice", "`never closed", "```so``` is code\nafter it"],
} as const;
/** A fence's characters that open none, in what the font draws as it should. */
const MENTIONS = ["Use `~~~` to start a fence", "with ~~~ or `code` in it"];
const HEADLINE = "[Ticket geut/otto#8 failed (status failed)]";
const LABEL = "[Not live: the Snapshot is from 2 minutes ago]";

const engines = [
	["Chromium", chromium],
	["WebKit", webkit],
] as const;

describe("Otto's lines in the Markdown font", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let model: FakeModels;
	let secondOpinion: FakeModels;
	let origin: string;

	const temp = (prefix: string) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		dirs.push(dir);
		return dir;
	};

	beforeAll(async () => {
		model = await startFakeAnthropic();
		secondOpinion = await startFakeOpenAI();
		const port = await freePort();
		origin = `http://127.0.0.1:${port}`;
		const secrets = join(temp("otto-e2e-secrets-"), "secrets.env");
		writeFileSync(
			secrets,
			`ANTHROPIC_API_KEY="a"\nOPENAI_API_KEY="o"\nOTTO_ANTHROPIC_API_URL="${model.url}"\nOTTO_OPENAI_API_URL="${secondOpinion.url}"\n`,
		);
		const host = start({
			name: "wrangler dev",
			args: [
				...[wranglerBin, "dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)],
				...["--inspector-port", String(await freePort()), "--persist-to", temp("otto-e2e-state-")],
				...["--env-file", secrets, "--show-interactive-dev-session=false"],
				...["--var", "OTTO_MODEL:anthropic/claude-sonnet-5-5"],
				...["--var", "OTTO_SECOND_OPINION_MODEL:openai/gpt-6.2-sol"],
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		const env = { OTTO_HOME: temp("otto-"), OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		const bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: temp("otto-project-") });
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
		for (const child of children) child.kill();
		await model?.stop();
		await secondOpinion?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	describe.each(engines)("in %s", (name, engine) => {
		const installed = existsSync(engine.executablePath());
		// Chromium is always there (CI installs it): missing, its tests fail rather than skip.
		const test = it.skipIf(engine === webkit && !installed);
		let browser: Browser;

		beforeAll(async () => {
			if (engine === chromium || installed) browser = await engine.launch();
		});
		afterAll(async () => {
			await browser?.close();
		});

		/** The app, linked, tall enough that no line scrolls while an answer streams. */
		const open = async (options: { width?: number; colorScheme?: "light" | "dark"; noFont?: boolean } = {}) => {
			const { width = 390, colorScheme = "dark", noFont = false } = options;
			const page = await browser.newPage({ viewport: { width, height: 6_000 }, colorScheme });
			const requested: string[] = [];
			page.on("request", (request) => requested.push(request.url()));
			page.on("websocket", (socket) => requested.push(socket.url().replace(/^ws/, "http")));
			if (noFont) await page.route("**/*.woff2", (route) => route.abort());
			await page.goto(origin);
			await page.waitForFunction(() => document.body.dataset.reach === "up");
			return { page, requested };
		};
		const say = async (page: Page, line: string) => {
			await page.locator("#input").fill(line);
			await page.locator("#send").click();
		};
		/** The body of Otto's last completed line, once it is `text` and the font settled. */
		const completed = async (page: Page, text: string) => {
			await page.waitForFunction(
				(text) => [...document.querySelectorAll("#log .line.otto > .text")].at(-1)?.textContent === text,
				text,
				{ timeout: 60_000 },
			);
			await page.evaluate(() => document.fonts.ready.then(() => {}));
			return page.locator("#log .line.otto > .text").last();
		};
		/** Otto answers `text` to a new line: its body. No two texts are the same, so an older line isn't taken for it. */
		const answered = async (page: Page, text: string) => {
			model.script({ text });
			await say(page, "go on");
			return completed(page, text);
		};
		/**
		 * Whether `row`, a whole row of the body matching `body`, is drawn differently with `declarations` on that body.
		 */
		const changes = async (page: Page, body: string, row: string, declarations: string) => {
			const box = () =>
				page.evaluate(
					([body, row]) => {
						const node = document.querySelector(body)?.firstChild as Text;
						const at = node.data.indexOf(row);
						const range = document.createRange();
						range.setStart(node, at);
						range.setEnd(node, at + row.length);
						const { x, y, height } = range.getBoundingClientRect();
						// Not the edges: the next row may still be growing.
						return { x, y: y + 2, height: height - 4, width: window.innerWidth - x };
					},
					[body, row] as const,
				);
			// The page may move meanwhile (its notifications' line showing, say): only a row that looks the same after counts.
			for (let i = 0; i < 10; i++) {
				const clip = await box();
				const asIs = await page.screenshot({ clip });
				await page.evaluate((rule) => {
					const sheet = document.styleSheets[0] as CSSStyleSheet;
					sheet.insertRule(rule, sheet.cssRules.length);
				}, `${body} { ${declarations} }`);
				const changed = await page.screenshot({ clip });
				await page.evaluate(() => {
					const sheet = document.styleSheets[0] as CSSStyleSheet;
					sheet.deleteRule(sheet.cssRules.length - 1);
				});
				if ((await page.screenshot({ clip })).equals(asIs)) return !asIs.equals(changed);
			}
			throw new Error(`never still: ${row}`);
		};
		/** The answer as it streams, and the Conversation's last line: alone, as older lines would wrap anew and move it. */
		const ANSWER = "#answer .line.otto > .text";
		const LAST = "#log .line.otto:last-child > .text";
		const SWAPS_OFF = "font-variant-ligatures: no-contextual !important";
		const SWAPS_ON = "font-variant-ligatures: normal !important";

		test("draws each mark while the answer streams and once it is said, in light and dark", async () => {
			for (const colorScheme of ["dark", "light"] as const) {
				const { page, requested } = await open({ colorScheme });
				// The marks, then enough words to still be streaming (5 a second) while they are looked at.
				const text = `${MARKS}\n${"and on ".repeat(30)}in ${colorScheme} ${name}`;
				model.script({ text });
				await say(page, "show me");
				await page.waitForFunction(
					(plain) => document.querySelector("#answer .text")?.textContent?.includes(`${plain}\nand`),
					PLAIN,
				);
				await page.evaluate(() => document.fonts.ready.then(() => {}));
				for (const body of [ANSWER, LAST]) {
					if (body.startsWith("#log")) {
						await completed(page, text);
					}
					for (const [mark, row] of Object.entries(STYLED)) {
						expect(await changes(page, body, row, SWAPS_OFF), `${colorScheme} ${body} ${mark}`).toBe(true);
					}
					expect(await changes(page, body, PLAIN, SWAPS_OFF), `${colorScheme} ${body} plain`).toBe(false);
				}
				// The dark palette in the dark theme only. Playwright's WebKit on Linux draws no palette but the first.
				if (engine === chromium) {
					const otherPalette = await changes(page, LAST, STYLED.code, "font-palette: normal !important");
					expect(otherPalette, colorScheme).toBe(colorScheme === "dark");
				}
				// Nothing from another origin.
				expect(requested).toContain(`${origin}/GeistMarkdown.woff2`);
				for (const url of requested) expect(new URL(url).origin).toBe(origin);
				await page.close();
			}
		});

		test("keeps the text, what is copied and the accessibility tree the source text", async () => {
			const { page } = await open();
			// Drawn with the font's swaps, then as raw text (its fence turns them off).
			for (const [text, swapped] of [
				[`${MARKS}\n${WIDE}\n${name}`, true],
				[`${MARKS}\n${WIDE}\n${LITERAL.backticks.join("\n")}\n${name}`, false],
			] as const) {
				const body = await answered(page, text);
				expect(await changes(page, LAST, STYLED.bold, SWAPS_OFF)).toBe(swapped);
				expect(
					await body.evaluate((node) => [...node.childNodes].map((child) => [child.nodeName, child.nodeValue])),
				).toEqual([["#text", text]]);
				expect(await page.locator("#log .line.otto").last().ariaSnapshot()).not.toMatch(
					/^\s*- (heading|list|link|code|strong|emphasis|checkbox)\b/m,
				);
				await body.evaluate((node) => getSelection()?.selectAllChildren(node));
				expect(await page.evaluate(() => getSelection()?.toString())).toBe(text);
				await page.keyboard.press("ControlOrMeta+c");
				await page.locator("#input").focus();
				await page.keyboard.press("ControlOrMeta+v");
				expect(await page.locator("#input").inputValue()).toBe(text);
				await page.locator("#input").fill("");
			}
			await page.close();
		});

		/**
		 * Whether a screenshot is of one colour from `x` to its right edge. Decoded in a page of its own (Otto's CSP takes no
		 * `data:` image).
		 */
		const blankFrom = async (png: Buffer, x: number) => {
			const page = await browser.newPage();
			const colours = await page.evaluate(
				async ([source, x]) => {
					const image = new Image();
					image.src = source;
					await image.decode();
					const canvas = document.createElement("canvas");
					[canvas.width, canvas.height] = [image.width, image.height];
					const context = canvas.getContext("2d") as CanvasRenderingContext2D;
					context.drawImage(image, 0, 0);
					const strip = context.getImageData(x, 0, image.width - x, image.height);
					return new Set(new Uint32Array(strip.data.buffer)).size;
				},
				[`data:image/png;base64,${png.toString("base64")}`, x] as const,
			);
			await page.close();
			return colours === 1;
		};
		/** Checks that nothing of the last line is drawn from its right edge to the page's. */
		const expectInside = async (page: Page, width: number, when: string) => {
			const body = page.locator(LAST);
			// Without the older lines, so the whole line shows, clear of the composer and its button.
			await page.evaluate(() => {
				const sheet = document.styleSheets[0] as CSSStyleSheet;
				sheet.insertRule("#log > :not(:last-child) { display: none }", sheet.cssRules.length);
			});
			const line = await body.locator("..").boundingBox();
			if (line === null) throw new Error("no line");
			// The whole width, not only the strip: WebKit leaves out of a clip the text it takes to be outside it.
			const shot = await page.screenshot({ clip: { x: 0, y: line.y, width, height: line.height } });
			expect(await blankFrom(shot, Math.ceil(line.x + line.width)), when).toBe(true);
			expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth), when).toBeLessThanOrEqual(1);
			expect(await page.evaluate(() => document.documentElement.scrollWidth), when).toBeLessThanOrEqual(width);
		};

		test("draws nothing past a line's box at phone widths, whatever wraps: said, turned or opened again", async () => {
			const { page } = await open({ width: 360 });
			const text = `${WIDE}\n${name}`;
			await answered(page, text);
			for (const width of [360, 390, 700, 360]) {
				await page.setViewportSize({ width, height: 6_000 });
				await expectInside(page, width, `${width}px`);
			}
			await page.close();
			// Opened with the line already there: it is drawn before the font loads.
			for (const width of [360, 390]) {
				const { page } = await open({ width });
				await completed(page, text);
				await expectInside(page, width, `opened at ${width}px`);
				await page.close();
			}
		});

		test("draws a message with a code fence or unpaired backticks literally, as it streams and once said", async () => {
			const { page } = await open({ width: 360 });
			for (const [kind, rows] of Object.entries(LITERAL)) {
				const text = `${rows.join("\n")}\n${"and on ".repeat(30)}in ${kind} ${name}`;
				model.script({ text });
				await say(page, "show me code");
				await page.waitForFunction(
					(start) => document.querySelector("#answer .text")?.textContent?.startsWith(start),
					`${rows.join("\n")}\nand`,
				);
				await page.evaluate(() => document.fonts.ready.then(() => {}));
				for (const body of [ANSWER, LAST]) {
					if (body === LAST) await completed(page, text);
					for (const row of rows) {
						expect(await changes(page, body, row, SWAPS_OFF), `${body} ${row}`).toBe(false);
						// The swaps would have changed it (but for tildes on their own).
						if (!row.startsWith("~~~")) {
							expect(await changes(page, body, row, SWAPS_ON), `${body} ${row}, swapped`).toBe(true);
						}
					}
				}
				expect(
					await page.locator(LAST).evaluate((node) => [...node.childNodes].map((child) => child.nodeValue)),
				).toEqual([text]);
				await expectInside(page, 360, kind);
				await page.reload();
				await page.waitForFunction(() => document.body.dataset.reach === "up");
			}
			await page.close();
		});

		test("keeps the marks drawn with a fence's characters that open none, and while code is still being written", async () => {
			const { page } = await open();
			const text = `${STYLED.heading}\n${MENTIONS.join("\n")}\n${STYLED.bold}\n\`${"and on ".repeat(20)}in ${name}\``;
			model.script({ text });
			await say(page, "how do I write code?");
			await page.waitForFunction(
				(bold) => document.querySelector("#answer .text")?.textContent?.includes(`${bold}\n\`and`),
				STYLED.bold,
			);
			await page.evaluate(() => document.fonts.ready.then(() => {}));
			for (const body of [ANSWER, LAST]) {
				if (body === LAST) await completed(page, text);
				for (const row of [STYLED.heading, ...MENTIONS, STYLED.bold]) {
					expect(await changes(page, body, row, SWAPS_OFF), `${body} ${row}`).toBe(true);
				}
			}
			await page.close();
		});

		test("leaves everything but the bodies of Otto's lines in its own font", async () => {
			const { page } = await open();
			const fonts = (selector: string) =>
				page
					.locator(selector)
					.evaluateAll((nodes) =>
						nodes.map((node) => getComputedStyle(node).fontFamily.split(",")[0]?.replaceAll('"', "")),
					);
			// The heads aren't part of the body.
			model.script({ text: `${HEADLINE}\n${LABEL}\n**The body** ${name}` });
			await say(page, "what happened?");
			await completed(page, `**The body** ${name}`);
			// A running tool, and a line said meanwhile, which waits in the outbox.
			const command = "echo '**tool** output'; sleep 6";
			model.script({ tool: "bash", args: { command, why: "The owner asked." } }, { text: "Ran." }, { text: "Yes." });
			secondOpinion.script({ text: '{"verdict": "agree", "reasoning": "It was asked for."}' });
			await say(page, "run it");
			await page.locator(".tool .output", { hasText: "**tool** output" }).waitFor({ timeout: 30_000 });
			await say(page, "**waiting**");
			await page.locator("#outbox .text", { hasText: "**waiting**" }).waitFor();
			expect(new Set(await fonts("#log .line.otto > .text"))).toEqual(new Set([FONT]));
			for (const selector of [
				...["#log .line.owner .text", ".line .headline", ".line .label", ".who", "#outbox .text", "#outbox .note"],
				...["#input", "#send", "h1", "#status", "#factory", "#notifications-text"],
			]) {
				const seen = await fonts(selector);
				expect(seen.length, selector).toBeGreaterThan(0);
				expect(new Set(seen), selector).toEqual(new Set(["system-ui"]));
			}
			expect(await fonts(".tool .output")).toEqual(["ui-monospace"]);
			await completed(page, "Yes.");
			await page.close();
		});

		test("shows the raw text in the system font when the font can't load", async () => {
			const { page } = await open({ noFont: true });
			const text = `${MARKS}\n${name}`;
			const body = await answered(page, text);
			expect(await page.evaluate(() => [...document.fonts].map((font) => font.status))).not.toContain("loaded");
			expect(await body.textContent()).toBe(text);
			for (const row of [...Object.values(STYLED), PLAIN]) {
				expect(await changes(page, LAST, row, "font-family: var(--system-font) !important"), row).toBe(false);
				expect(await changes(page, LAST, row, "visibility: hidden"), row).toBe(true);
			}
			await page.close();
		});
	});
});
