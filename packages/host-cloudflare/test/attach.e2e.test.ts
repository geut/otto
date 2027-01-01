// An image pasted or attached in the phone app's composer, and shown in its line once said (#69), in a real browser: `wrangler dev` hosts Otto on the
// scripted model, which answers an image with what it saw of it, and serves the app. The page's Chord socket goes through
// a proxy here where a test loses Otto's word on a send. The last test runs in WebKit too, as an iPhone, where Playwright
// has it installed (not in CI).
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Browser,
	type BrowserContext,
	type BrowserContextOptions,
	chromium,
	devices,
	type Page,
	type WebSocketRoute,
	webkit,
} from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { madePng } from "../../core/test/made-png.ts";
import { config, freePort, start, wranglerBin } from "./processes.ts";

const fixture = (name: string) => readFileSync(new URL(`../../core/test/fixtures/${name}`, import.meta.url));
const PNG = { name: "screenshot.png", mimeType: "image/png", buffer: fixture("screenshot.png") };
const JPEG = { name: "screenshot.jpg", mimeType: "image/jpeg", buffer: fixture("screenshot.jpg") };

const dirs: string[] = [];
const children: Array<ReturnType<typeof start>> = [];
const pageLog: string[] = [];
let browser: Browser;
let context: BrowserContext;

/** Otto under `wrangler dev` on `model`; gives the app's address. */
async function startHost(model: string): Promise<string> {
	const port = await freePort();
	const state = realpathSync(mkdtempSync(join(tmpdir(), "otto-e2e-state-")));
	dirs.push(state);
	const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port), "--var", `OTTO_MODEL:${model}`];
	args.push("--inspector-port", String(await freePort()), "--persist-to", state);
	const host = start({
		name: `wrangler dev (${model})`,
		args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
		env: {},
	});
	children.push(host);
	await host.until("Ready on");
	return `http://127.0.0.1:${port}/`;
}

const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });
const reachIs = (page: Page, reach: string) =>
	eventually(async () => expect(await page.evaluate(() => document.body.dataset.reach)).toBe(reach));

async function open(url: string, within = context): Promise<Page> {
	const page = await within.newPage();
	page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
	page.on("pageerror", (error) => pageLog.push(`pageerror: ${error.message}`));
	// Has Playwright take the file picker over from now on: asked for only with a key press, it can come too late.
	page.on("filechooser", () => {});
	await page.goto(url);
	await reachIs(page, "up");
	return page;
}

const input = (page: Page) => page.getByLabel("Say to Otto");
const attachButton = (page: Page) => page.getByRole("button", { name: /^Attach/ });
const removeButton = (page: Page) => page.getByRole("button", { name: "Remove the image" });
const sendButton = (page: Page) => page.getByRole("button", { name: "Send", exact: true });
const thumbnail = (page: Page) => page.getByRole("region", { name: "Attached image" }).locator("img");
const failed = (page: Page) => page.locator("#outbox .said.failed");
/** The lines' text, without their times and what each says of its image. */
const lines = (page: Page) =>
	page.locator("#log .line").evaluateAll((all) =>
		all.map((line) => {
			const copy = line.cloneNode(true) as HTMLElement;
			for (const other of copy.querySelectorAll(".image, .when, .arrived")) other.remove();
			return copy.textContent ?? "";
		}),
	);
/** The owner's last line in the Conversation, its image, and the button that opens it. */
const ownLine = (page: Page) => page.locator("#log .line.owner").last();
const inlineImage = (page: Page) => ownLine(page).locator("img");
const openImage = (page: Page) => ownLine(page).getByRole("button", { name: "Your image: open it at full size" });
const viewer = (page: Page) => page.getByRole("dialog", { name: "Your image, at full size" });

/** The owner's last line shows its image, `width` pixels wide in itself. */
const inlineDrawn = (page: Page, width = 320) =>
	eventually(async () => {
		expect(await inlineImage(page).isVisible()).toBe(true);
		expect(await inlineImage(page).evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(width);
	});

/** Picks `file` as the owner does: "Attach", then the browser's file picker. */
async function pick(page: Page, file: typeof PNG): Promise<void> {
	const [chooser] = await Promise.all([page.waitForEvent("filechooser"), attachButton(page).click()]);
	await chooser.setFiles(file);
}

/** The thumbnail shows, drawn from the image itself, at its size. */
const thumbnailDrawn = (page: Page, width = 320) =>
	eventually(async () => {
		expect(await thumbnail(page).isVisible()).toBe(true);
		expect(await thumbnail(page).evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(width);
	});

const paste = (page: Page, file: typeof PNG) =>
	input(page).evaluate(
		(node, { name, mimeType, bytes }) => {
			const clipboardData = new DataTransfer();
			clipboardData.items.add(new File([new Uint8Array(bytes)], name, { type: mimeType }));
			node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		},
		{ name: file.name, mimeType: file.mimeType, bytes: [...file.buffer] },
	);

beforeAll(async () => {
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

describe("an image in the phone app's composer", () => {
	let url: string;
	beforeAll(async () => {
		url = await startHost("faux/faux-1");
	});

	it("is pasted from the clipboard as a thumbnail, with no text, and sent alone; pasted text is still text", async () => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		const page = await open(url);
		await page.evaluate(
			async (bytes) => {
				const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
				await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
			},
			[...PNG.buffer],
		);
		await input(page).focus();
		await page.keyboard.press("Control+V");
		await thumbnailDrawn(page);
		expect(await input(page).inputValue()).toBe("");
		expect(await page.locator("#attached").textContent()).toMatch(/^Image attached: /);

		await sendButton(page).click();
		await eventually(async () => {
			const said = await lines(page);
			expect(said).toHaveLength(2);
			expect(said[1]).toMatch(/saw image\/png 320x200 #[0-9a-f]{8}, with no note/);
		});
		expect(await thumbnail(page).count()).toBe(0);
		expect(await page.locator("#outbox .said").count()).toBe(0);

		await page.evaluate(() => navigator.clipboard.writeText("just words"));
		await input(page).focus();
		await page.keyboard.press("Control+V");
		await eventually(async () => expect(await input(page).inputValue()).toBe("just words"));
		expect(await thumbnail(page).count()).toBe(0);
	});

	it("is picked, removed and sent by keyboard; without it only the text goes, and nothing with no text", async () => {
		const page = await open(url);
		const before = (await lines(page)).length;
		expect(await page.locator("#attach-file").getAttribute("accept")).toBe("image/png,image/jpeg");
		// A paste with no image file is the browser's.
		const taken = await input(page).evaluate((node) => {
			const event = new ClipboardEvent("paste", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
			return !node.dispatchEvent(event);
		});
		expect(taken).toBe(false);

		await attachButton(page).focus();
		const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Enter")]);
		expect(chooser.isMultiple()).toBe(false);
		await chooser.setFiles(JPEG);
		await thumbnailDrawn(page);
		expect(await page.locator("#attachment-name").textContent()).toBe("screenshot.jpg");
		expect(await page.locator("#attached").textContent()).toBe("Image attached: screenshot.jpg.");
		// Nothing is wider than the phone.
		expect(await page.evaluate(() => document.querySelector("#composer")?.scrollWidth)).toBeLessThanOrEqual(360);

		// With the on-screen keyboard open there is still room for it, and for the text.
		await page.setViewportSize({ width: 320, height: 340 });
		await page.waitForSelector("body[data-short]");
		for (const part of [thumbnail(page), removeButton(page), attachButton(page), sendButton(page)]) {
			const box = await part.boundingBox();
			expect((box?.y ?? 999) + (box?.height ?? 999)).toBeLessThanOrEqual(340);
		}
		expect((await input(page).boundingBox())?.width).toBeGreaterThan(90);
		await page.setViewportSize({ width: 360, height: 640 });

		await removeButton(page).focus();
		await page.keyboard.press("Enter");
		await eventually(async () => expect(await thumbnail(page).count()).toBe(0));
		expect(await page.locator("#attached").textContent()).toBe("Image removed.");
		expect(await attachButton(page).evaluate((node) => node === document.activeElement)).toBe(true);
		await sendButton(page).click();
		await input(page).fill("only words");
		await sendButton(page).click();
		await eventually(async () => {
			const said = (await lines(page)).slice(before);
			expect(said).toHaveLength(2);
			expect(said[1]).toContain('heard "only words"');
		});

		// The same file again, with a note.
		await pick(page, JPEG);
		await thumbnailDrawn(page);
		await input(page).fill("what is this?");
		await input(page).press("Enter");
		await eventually(async () => {
			const said = (await lines(page)).slice(before);
			expect(said).toHaveLength(4);
			expect(said[3]).toMatch(/saw image\/jpeg 320x200 #[0-9a-f]{8}, with "what is this\?"/);
		});
		expect(await input(page).inputValue()).toBe("");
		expect(await thumbnail(page).count()).toBe(0);
	});

	it("isn't attached when it isn't a PNG or JPEG, or is over 10 MB, and the composer says so", async () => {
		const page = await open(url);
		const problem = page.locator("#attach-problem");
		const gif = { name: "moving.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a, and more") };
		const says = (text: string) =>
			eventually(async () => {
				expect(await problem.isVisible()).toBe(true);
				expect(await problem.textContent()).toContain(text);
				expect(await page.locator("#attached").textContent()).toBe(await problem.textContent());
				expect(await thumbnail(page).count()).toBe(0);
			});
		await pick(page, { name: "big.png", mimeType: "image/png", buffer: Buffer.concat([PNG.buffer], 10_000_001) });
		await says("at most 10 MB");
		await pick(page, { ...gif, name: "renamed.png", mimeType: "image/png" });
		await says("Only PNG and JPEG screenshots can be sent");
		await pick(page, PNG);
		await thumbnailDrawn(page);
		expect(await problem.isVisible()).toBe(false);
		await removeButton(page).click();
		await paste(page, gif);
		await says("Only PNG and JPEG screenshots can be sent");
	});

	it("shows Otto's reason on the failed message when Otto can't open it", async () => {
		const page = await open(url);
		await pick(page, { ...PNG, name: "cut.png", buffer: PNG.buffer.subarray(0, 60) });
		await input(page).fill("a damaged one");
		await sendButton(page).click();
		await eventually(async () => expect(await failed(page).textContent()).toContain("Otto couldn't open that image"));
		expect(await failed(page).textContent()).toContain("a damaged one");
		expect(await failed(page).getByRole("button").allTextContents()).toEqual(["Dismiss"]);
		await failed(page).getByRole("button", { name: "Dismiss" }).click();
		expect(await failed(page).count()).toBe(0);
	});

	it("is sent again after its result was lost, without a second copy in the Conversation", async () => {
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
		const page = await open(url);
		const copies = async (on: Page) => (await lines(on)).filter((line) => line === "Yousaid once").length;
		losing = true;
		await paste(page, PNG);
		await thumbnailDrawn(page);
		await input(page).fill("said once");
		await sendButton(page).click();
		await eventually(async () => expect(await page.locator("#outbox .said.sending img").isVisible()).toBe(true));
		// Otto took it, as another page sees; this one never hears.
		const direct = await browser.newContext();
		const other = await open(url, direct);
		await eventually(async () => expect(await copies(other)).toBe(1));
		losing = false;
		await socket?.close();
		await eventually(async () => expect(await failed(page).textContent()).toContain("Sent, not confirmed"));
		expect(
			await failed(page)
				.locator("img")
				.evaluate((img) => (img as HTMLImageElement).naturalWidth),
		).toBe(320);
		await reachIs(page, "up");
		await failed(page).getByRole("button", { name: "Send again" }).click();
		await eventually(async () => expect(await page.locator("#outbox .said").count()).toBe(0));
		// A line after it: a second copy would come before.
		await input(page).fill("and then");
		await sendButton(page).click();
		await eventually(async () => expect((await lines(page)).at(-1)).toContain('heard "and then"'));
		expect(await copies(page)).toBe(1);
		await direct.close();
	});

	it("stays in the composer while Otto can't be reached, and goes once it can", async () => {
		let socket: WebSocketRoute | undefined;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			socket = ws;
			ws.connectToServer();
		});
		const page = await open(url);
		await pick(page, PNG);
		await thumbnailDrawn(page);
		await input(page).fill("when you can");
		await context.unrouteAll();
		await context.routeWebSocket(/\/chord$/, (ws) => ws.close());
		await socket?.close();
		await reachIs(page, "down");
		expect(await sendButton(page).isDisabled()).toBe(true);
		await input(page).press("Enter");
		expect(await input(page).inputValue()).toBe("when you can");
		expect(await thumbnail(page).isVisible()).toBe(true);
		expect(await page.locator("#outbox .said").count()).toBe(0);
		await context.unrouteAll();
		await context.routeWebSocket(/\/chord$/, (ws) => void ws.connectToServer());
		await reachIs(page, "up");
		await input(page).press("Enter");
		await eventually(async () => expect((await lines(page)).at(-1)).toMatch(/saw image\/png .*"when you can"/));
	});

	it("keeps Send above a keyboard that shrinks only what is visible, beside a long note and an open Needs you", async () => {
		const page = await open(url);
		await input(page).fill("unsure PR 69");
		await sendButton(page).click();
		const answerOne = page.getByRole("button", { name: /^Answer a Needs you \(/ });
		await eventually(async () => expect(await answerOne.isVisible()).toBe(true));
		await pick(page, PNG);
		await thumbnailDrawn(page);
		await input(page).fill(Array.from({ length: 12 }, (_, i) => `note line ${i}`).join("\n"));
		// As iOS does: the layout viewport, and so every media query, stays as it was.
		const showOnly = (height: number) =>
			page.evaluate((visible) => {
				Object.defineProperty(visualViewport, "height", { configurable: true, get: () => visible });
				visualViewport?.dispatchEvent(new Event("resize"));
			}, height);
		for (const visible of [340, 240]) {
			await showOnly(visible);
			expect(await page.evaluate(() => innerHeight)).toBe(640);
			const parts = { answerOne, attach: attachButton(page), input: input(page), send: sendButton(page) };
			for (const [name, part] of Object.entries({ ...parts, thumbnail: thumbnail(page), remove: removeButton(page) })) {
				const box = await part.boundingBox();
				expect(box?.y ?? -1, `${name} at ${visible}`).toBeGreaterThanOrEqual(0);
				expect((box?.y ?? 999) + (box?.height ?? 999), `${name} at ${visible}`).toBeLessThanOrEqual(visible);
			}
		}
		await sendButton(page).click();
		await eventually(async () => expect((await lines(page)).at(-1)).toMatch(/saw image\/png .*note line 0/s));
	});

	it.skipIf(!existsSync(webkit.executablePath()))(
		"is pasted, picked, removed and sent on an iPhone's WebKit",
		async () => {
			const safari = await webkit.launch();
			try {
				const iphone = await safari.newContext(devices["iPhone 15"] as BrowserContextOptions);
				const page = await open(url, iphone);
				await pick(page, JPEG);
				await thumbnailDrawn(page);
				await removeButton(page).tap();
				await eventually(async () => expect(await thumbnail(page).count()).toBe(0));
				await paste(page, PNG);
				await thumbnailDrawn(page);
				await input(page).fill("from an iPhone");
				await sendButton(page).tap();
				await eventually(async () => expect((await lines(page)).at(-1)).toMatch(/saw image\/png .*"from an iPhone"/));
				await inlineDrawn(page);
				await openImage(page).tap();
				expect(await viewer(page).locator("img").isVisible()).toBe(true);
				await viewer(page).getByRole("button", { name: "Close" }).tap();
				await eventually(async () => expect(await viewer(page).count()).toBe(0));
			} finally {
				await safari.close();
			}
		},
	);
});

describe("an image in its line of the Conversation", () => {
	let url: string;
	beforeAll(async () => {
		url = await startHost("faux/faux-1");
	});

	const say = async (page: Page, file: typeof PNG | undefined, text: string) => {
		const before = (await lines(page)).length;
		if (file !== undefined) {
			await pick(page, file);
			await eventually(async () => expect(await thumbnail(page).isVisible()).toBe(true));
		}
		await input(page).fill(text);
		await sendButton(page).click();
		await eventually(async () => expect(await lines(page)).toHaveLength(before + 2));
	};

	it("shows above its note, after a reload and in another browser too, and opens at full size", async () => {
		const page = await open(url);
		await say(page, PNG, "what is this?");
		await inlineDrawn(page);
		const shows = async (on: Page) => {
			await inlineDrawn(on);
			const image = await inlineImage(on).boundingBox();
			const note = await ownLine(on).locator(".text").boundingBox();
			const line = await ownLine(on).boundingBox();
			expect(await ownLine(on).locator(".text").textContent()).toBe("what is this?");
			expect(note?.y).toBeGreaterThanOrEqual((image?.y ?? 0) + (image?.height ?? 999));
			expect((image?.x ?? 0) + (image?.width ?? 999)).toBeLessThanOrEqual((line?.x ?? 0) + (line?.width ?? 0));
			expect((image?.width ?? 0) / (image?.height ?? 1)).toBeCloseTo(320 / 200, 1);
			expect(await on.evaluate(() => document.querySelector("main")?.scrollWidth)).toBeLessThanOrEqual(360);
		};
		await shows(page);
		await page.reload();
		await reachIs(page, "up");
		await shows(page);
		const elsewhere = await browser.newContext({ viewport: { width: 360, height: 640 } });
		await shows(await open(url, elsewhere));
		await elsewhere.close();

		// By keyboard, then by its button; the focus comes back to the image.
		await openImage(page).focus();
		await page.keyboard.press("Enter");
		const large = viewer(page).locator("img");
		await eventually(async () => expect((await large.boundingBox())?.width).toBe(320));
		await page.keyboard.press("Escape");
		await eventually(async () => expect(await viewer(page).count()).toBe(0));
		expect(await openImage(page).evaluate((node) => node === document.activeElement)).toBe(true);
		await openImage(page).click();
		await viewer(page).getByRole("button", { name: "Close" }).click();
		await eventually(async () => expect(await viewer(page).count()).toBe(0));
	});

	it("shows alone with no text, and one larger than the screen opens at its own size, scrolled to its edges", async () => {
		const page = await open(url);
		await say(page, { ...PNG, buffer: Buffer.from(madePng(1200, 1800, false)) }, "");
		await inlineDrawn(page, 1200);
		expect(await ownLine(page).locator("p").count()).toBe(0);
		// The newest lines stay in view as it loads.
		const fromEnd = () =>
			page.evaluate(() => {
				const main = document.querySelector("main") as HTMLElement;
				return main.scrollHeight - main.scrollTop - main.clientHeight;
			});
		expect(await fromEnd()).toBeLessThan(48);
		await openImage(page).click();
		const large = viewer(page).locator("img");
		await eventually(async () => expect((await large.boundingBox())?.width).toBe(1200));
		expect((await large.boundingBox())?.x).toBe(0);
		const reached = await page.locator("#viewer-image").evaluate((view) => {
			view.scrollTo(9999, 9999);
			return [view.scrollLeft + view.clientWidth, view.scrollTop + view.clientHeight];
		});
		expect(reached).toEqual([1200, 1800]);
		expect(await viewer(page).getByRole("button", { name: "Close" }).isVisible()).toBe(true);
	});

	it("isn't read again as the Conversation goes on, nor drawn for words that look like one", async () => {
		await context.addInitScript(() => {
			const made: string[] = [];
			const create = URL.createObjectURL;
			URL.createObjectURL = (blob) => {
				const made1 = create.call(URL, blob);
				made.push(made1);
				return made1;
			};
			Object.assign(window, { made });
		});
		const page = await open(url);
		await say(page, JPEG, "once");
		await inlineDrawn(page);
		const settled = () =>
			eventually(async () => expect(await page.locator("#log .image.loading, #log .image.failed").count()).toBe(0));
		const made = () => page.evaluate(() => (window as unknown as { made: string[] }).made.length);
		await settled();
		const before = await made();
		const images = await page.locator("#log img").count();
		await say(page, undefined, "[image] just words");
		expect(await ownLine(page).locator(".text").textContent()).toBe("[image] just words");
		expect(await page.locator("#log img").count()).toBe(images);
		expect(await made()).toBe(before);
	});

	it("says so in its place when it can't be loaded, and the rest of the Conversation still shows", async () => {
		const writer = await open(url);
		await say(writer, PNG, "a lost one");
		await inlineDrawn(writer);
		// Otto's images come damaged on this page's link.
		const signature = PNG.buffer.subarray(0, 8);
		let damaged = 0;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			const server = ws.connectToServer();
			ws.onMessage((message) => server.send(message));
			server.onMessage((message) => {
				if (typeof message !== "string") {
					const at = message.indexOf(signature);
					if (at >= 0) {
						message.fill(0, at, at + signature.length);
						damaged += 1;
					}
				}
				ws.send(message);
			});
		});
		const page = await open(url);
		await eventually(async () =>
			expect(await ownLine(page).locator(".image").textContent()).toBe("Couldn't load the image."),
		);
		expect(damaged).toBeGreaterThan(0);
		expect(await inlineImage(page).count()).toBe(0);
		expect(await ownLine(page).locator(".text").textContent()).toBe("a lost one");
		expect(await lines(page)).toEqual(await lines(writer));
		await say(page, undefined, "still here");
		expect((await lines(page)).at(-1)).toContain('heard "still here"');
	});

	it("says so when its read stalls, and the others still load on the same link", async () => {
		const writer = await open(url);
		await say(writer, PNG, "an earlier one");
		await inlineDrawn(writer);
		await say(writer, PNG, "a stalled one");
		await inlineDrawn(writer);
		// The first image Otto sends on this page's link, the newest line's, never arrives. All else does.
		const signature = PNG.buffer.subarray(0, 8);
		let withheld = 0;
		let sockets = 0;
		await context.routeWebSocket(/\/chord$/, (ws) => {
			sockets += 1;
			const server = ws.connectToServer();
			ws.onMessage((message) => server.send(message));
			server.onMessage((message) => {
				if (withheld === 0 && typeof message !== "string" && message.includes(signature)) withheld += 1;
				else ws.send(message);
			});
		});
		const page = await open(url);
		await eventually(async () => expect(withheld).toBe(1));
		const stalled = ownLine(page).locator(".image");
		expect(await stalled.textContent()).toBe("Loading the image…");
		await stalled.getByText("Couldn't load the image.").waitFor({ timeout: 40_000 });
		const earlier = page.locator("#log .line.owner").filter({ hasText: "an earlier one" });
		await eventually(async () => expect(await earlier.locator("img").isVisible()).toBe(true));
		expect(sockets).toBe(1);
	});
});

describe("an image sent to an Otto whose model can't look at images", () => {
	it("fails, naming the model and the setting to change, and can be sent again", async () => {
		const page = await open(await startHost("faux/blind"));
		await pick(page, PNG);
		await thumbnailDrawn(page);
		await sendButton(page).click();
		await eventually(async () => {
			const text = await failed(page).textContent();
			expect(text).toContain("Otto's model, faux/blind, can't look at images");
			expect(text).toContain("Set OTTO_MODEL to a model that can");
		});
		expect(await lines(page)).toEqual([]);
		expect(await failed(page).getByRole("button").allTextContents()).toEqual(["Send again", "Dismiss"]);
	});
});
