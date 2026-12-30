// The checked-in avatars of `docs/research/avatars/`: what the sheet's script draws, as Chromium shows it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BODY_PLANS, drawAvatar } from "@otto/core/avatar";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../core/scripts/avatar-sheet.ts", import.meta.url));
const checkedIn = fileURLToPath(new URL("../../../docs/research/avatars", import.meta.url));
const contents = (directory: string) =>
	Object.fromEntries(readdirSync(directory).map((name) => [name, readFileSync(join(directory, name), "utf8")]));

let browser: Browser;
beforeAll(async () => {
	browser = await chromium.launch();
});
afterAll(() => browser?.close());

it("draws the checked-in files again, unchanged", () => {
	const again = mkdtempSync(join(tmpdir(), "otto-avatars-"));
	try {
		execFileSync(process.execPath, [script, again]);
		expect(contents(again)).toEqual(contents(checkedIn));
	} finally {
		rmSync(again, { recursive: true, force: true });
	}
});

it("shows at least four robots of each body plan, large and at 24 px, without loading anything else", async () => {
	const page = await browser.newPage({ viewport: { width: 800, height: 1000 } });
	const requested: string[] = [];
	page.on("request", (request) => requested.push(request.url()));
	const sheet = pathToFileURL(join(checkedIn, "contact-sheet.svg")).href;
	await page.goto(sheet);
	const sizes = await page
		.locator('[data-slot="avatar"]')
		.evaluateAll((avatars) => avatars.map((avatar) => Math.round(avatar.getBoundingClientRect().width)));
	const samples = readdirSync(checkedIn).filter((name) => name !== "contact-sheet.svg");
	for (const plan of BODY_PLANS) {
		expect(samples.filter((name) => name.startsWith(plan)).length, plan).toBeGreaterThanOrEqual(4);
	}
	// Each sample is there in colour and as a shape alone, beside those of the mocks.
	expect(sizes.filter((size) => size === 24).length).toBeGreaterThanOrEqual(samples.length * 2);
	expect(sizes.filter((size) => size === 64).length).toBeGreaterThanOrEqual(samples.length * 2);
	expect(requested).toEqual([sheet]);
	await page.close();
});

it("draws robots that differ by shape alone at 24 px, as images", async () => {
	const seeds = Array.from({ length: 20 }, (_, index) => (index + 1).toString(16).padStart(32, "0"));
	const images = seeds.map((seed) => {
		const { svg } = drawAvatar(seed, { mono: true, light: false });
		return `data:image/svg+xml,${encodeURIComponent(svg)}`;
	});
	const page = await browser.newPage();
	/** For each image, which of its 24 by 24 pixels the robot covers by half or more. */
	const shapes = await page.evaluate(async (sources) => {
		const drawn: boolean[][] = [];
		for (const source of sources) {
			const image = new Image(24, 24);
			image.src = source;
			await image.decode();
			const context = new OffscreenCanvas(24, 24).getContext("2d");
			context?.drawImage(image, 0, 0, 24, 24);
			const { data = [] } = context?.getImageData(0, 0, 24, 24) ?? {};
			drawn.push(Array.from({ length: 24 * 24 }, (_, pixel) => (data[pixel * 4] ?? 0) > 127));
		}
		return drawn;
	}, images);
	for (const [index, shape] of shapes.entries()) {
		expect(shape.filter(Boolean).length, seeds[index]).toBeGreaterThan(60);
		for (const [other, otherShape] of shapes.slice(0, index).entries()) {
			const differing = shape.filter((covered, pixel) => covered !== otherShape[pixel]).length;
			expect(differing, `seeds ${other + 1} and ${index + 1}`).toBeGreaterThanOrEqual(10);
		}
	}
	await page.close();
});
