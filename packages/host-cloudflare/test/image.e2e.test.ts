// End to end for an image said to Otto (#69): a real workerd under `wrangler dev` hosts Otto, which fits the image with
// pi-images' WebAssembly and stores it in the object's SQLite, with its limit of 2 MB a string. Images are said and read
// back over a Chord link, as the phone app does. The first tests run on the scripted model, which says what it saw; the
// others on the real models, with their provider pointed at a fake on loopback, to see what a provider gets.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { imageMarker } from "@otto/core/testing";
import { type BridgePrincipal, OttoView } from "@otto/factory-bridge/v1";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { madePng } from "../../core/test/made-png.ts";
import { screen } from "../../factory-bridge/src/tui/screen.ts";
import { FACTORY_TOKEN, startFakeFactory } from "../../factory-bridge/test/fake-factory.ts";
import { startFakeGitHub } from "./fake-github.ts";
import { type FakeModels, startFakeAnthropic, startFakeOpenAI } from "./fake-models.ts";
import { startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, sleep, start, wranglerBin } from "./processes.ts";

/** A PNG of noise just under the 10 MB Otto takes: the hardest to fit, as noise hardly compresses. */
const LARGE = madePng(3150, 3150, true);
const fixture = (name: string) =>
	new Uint8Array(readFileSync(new URL(`../../core/test/fixtures/${name}`, import.meta.url)));
const SMALL = fixture("screenshot.png");

type Held = Reference<typeof Conversation>;

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
const children: Array<ReturnType<typeof start>> = [];

const tempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
};

/** Otto under `wrangler dev` on `port`, keeping its state in `dir`, with these settings beside the tests' config. */
async function startHost(port: number, dir: string, model: string, settings: Record<string, string> = {}) {
	const envFile = join(dir, "settings.env");
	writeFileSync(
		envFile,
		Object.entries(settings)
			.map(([name, value]) => `${name}="${value}"\n`)
			.join(""),
	);
	const host = start({
		name: `wrangler dev (${model})`,
		args: [
			...[wranglerBin, "dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)],
			...["--inspector-port", String(await freePort()), "--persist-to", join(dir, "state")],
			...["--env-file", envFile, "--var", `OTTO_MODEL:${model}`, "--show-interactive-dev-session=false"],
		],
		env: {},
	});
	children.push(host);
	await host.until("Ready on");
	return host;
}

/** `use` Otto's Conversation over a Chord link of its own, as the phone app holds it. */
async function overChord<T>(port: number, use: (conversation: Held) => Promise<T>): Promise<T> {
	const client = createHost<OttoPrincipal>({ onError: (error) => console.error("chord client", error) });
	await client.load([], BACKGROUND_CONTEXT);
	const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
	client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
	const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
	try {
		return await use(conversation);
	} finally {
		conversation.release();
		await client.close(BACKGROUND_CONTEXT);
	}
}

const sayImage = (conversation: Held, image: Uint8Array, note?: string, requestId: string = crypto.randomUUID()) =>
	conversation.sayImage(
		{ image, type: "image/png", requestId, ...(note === undefined ? {} : { note }) },
		BACKGROUND_CONTEXT,
	);

/** Wait for Otto's first answer after the owner's line `note`, and return it with that line's ID. */
async function answerTo(conversation: Held, note: string) {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const lines = conversation.entries.value;
		const at = lines.findLastIndex((line) => line.who === "owner" && line.text === note);
		const answer = lines.slice(at + 1).find((line) => line.who === "otto");
		if (at >= 0 && answer !== undefined && !conversation.answering.value) {
			return { line: lines[at]?.id ?? "", answer: answer.text };
		}
		if (Date.now() > deadline) throw new Error(`no answer to ${note}: ${JSON.stringify(lines)}`);
		await sleep(50);
	}
}

/** The image `line` carries, as Otto gives it back. */
async function readBack(conversation: Held, line: string) {
	const read = await conversation.readImage({ line }, BACKGROUND_CONTEXT);
	if (read.result !== "image") throw new Error(`${line} carries no image`);
	return read;
}

/** How many lines the owner has said. Otto's own show on a new link only once their sources are looked up. */
const ownerLines = (conversation: Held) => conversation.entries.value.filter(({ who }) => who === "owner").length;

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Pieces of `image` as a text would hold them, in base64: from its start, its middle and near its end. */
const pieces = (image: Uint8Array) =>
	[0, 0.5, 0.9].map((part) => {
		const from = Math.floor((image.length * part) / 3) * 3;
		return base64(image.subarray(from, from + 36));
	});

beforeEach(() => {
	onTestFailed(() => {
		for (const child of children) {
			process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
		}
	});
});

afterAll(async () => {
	for (const child of children) child.kill();
	for (const stop of stops) await stop();
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("an image said to Otto in its Durable Object", () => {
	const dir = tempDir("otto-e2e-image-");
	const NOTE = "what does this screenshot say?";
	const requestId = crypto.randomUUID();
	let port: number;
	let host: ReturnType<typeof start>;
	/** The large image's line, and its bytes as Otto kept them. */
	let kept: { line: string; bytes: Uint8Array };

	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { instance: string; modelCalls: number };

	/** The large image's line still lists it, reads back the same, and isn't said again by the same request. */
	const expectKept = () =>
		overChord(port, async (conversation) => {
			expect(conversation.images.value.filter(({ line }) => line === kept.line)).toEqual([
				expect.objectContaining({ bytes: kept.bytes.length, shrunk: true }),
			]);
			const read = await readBack(conversation, kept.line);
			expect(Buffer.compare(read.image, kept.bytes)).toBe(0);
			const lines = ownerLines(conversation);
			const { modelCalls } = await debug();
			expect(await sayImage(conversation, SMALL, NOTE, requestId)).toEqual({ result: "said" });
			await sleep(500);
			expect(ownerLines(conversation)).toBe(lines);
			expect((await debug()).modelCalls).toBe(modelCalls);
		});

	beforeAll(async () => {
		port = await freePort();
		host = await startHost(port, dir, "faux/faux-1");
	});

	it("takes a 10 MB PNG over /chord, stores it fitted, and answers about it", async () => {
		expect(LARGE.length).toBeGreaterThan(9_500_000);
		expect(LARGE.length).toBeLessThan(10_000_000);
		await overChord(port, async (conversation) => {
			expect(await sayImage(conversation, LARGE, NOTE, requestId)).toEqual({ result: "said" });
			const { line, answer } = await answerTo(conversation, NOTE);
			const { type, image } = await readBack(conversation, line);
			const [listed] = conversation.images.value;
			expect(listed).toMatchObject({ line, type, bytes: image.length, shrunk: true });
			const { width = 0, height = 0 } = listed ?? {};
			expect(Math.max(width, height)).toBeLessThanOrEqual(2000);
			// It stays an image worth looking at.
			expect(Math.min(width, height)).toBeGreaterThan(500);
			expect(base64(image).length).toBeLessThanOrEqual(1_500_000);
			// The model saw the very image Otto kept.
			expect(answer).toBe(
				`saw ${type} ${width}x${height} #${await imageMarker(image)}, with ${JSON.stringify(NOTE)} (line 1)`,
			);
			kept = { line, bytes: image };
		});
	});

	it("still has the image after the object hibernates", async () => {
		await sleep(1_000);
		const before = await debug();
		await sleep(20_000);
		// A new instance: fitting an image left no timer pending, which would have kept the object awake.
		expect((await debug()).instance).not.toBe(before.instance);
		await expectKept();
	});

	it("still has the image after the runtime is killed and started again", async () => {
		const exited = new Promise((resolve) => host.child.once("exit", resolve));
		host.kill();
		await exited;
		host = await startHost(port, dir, "faux/faux-1");
		await expectKept();
	});

	it("refuses what isn't a PNG or JPEG, and an oversized file, without asking the model", async () => {
		const before = await debug();
		await overChord(port, async (conversation) => {
			const lines = ownerLines(conversation);
			const gif = new Uint8Array(Buffer.from("GIF89a, whatever its name says"));
			expect(await sayImage(conversation, gif, "a gif")).toEqual({
				result: "unsupported_type",
				message: expect.stringContaining("only PNG and JPEG"),
			});
			const oversized = new Uint8Array(12_000_000);
			oversized.set(LARGE);
			expect(await sayImage(conversation, oversized, "too big")).toEqual({
				result: "too_large",
				message: expect.stringContaining("over 10 MB"),
			});
			expect(await sayImage(conversation, SMALL.subarray(0, 60), "cut short")).toEqual({
				result: "unreadable",
				message: expect.any(String),
			});
			// Otto carries on, on the same link.
			expect(await sayImage(conversation, SMALL, "a small one")).toEqual({ result: "said" });
			const { answer } = await answerTo(conversation, "a small one");
			expect(answer).toContain(`saw image/png 320x200 #${await imageMarker(SMALL)}`);
			expect(ownerLines(conversation)).toBe(lines + 1);
		});
		expect((await debug()).modelCalls).toBe(before.modelCalls + 1);
	});

	it("shows in `otto tui` as a marker before its note", async () => {
		const env = { OTTO_HOME: tempDir("otto-"), OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		const tui = start({ name: "otto tui --serve", args: [cli, "tui", "--serve"], env });
		children.push(tui);
		await tui.until("serving the TUI at");
		const [, url = "", tokenFile = ""] = /serving the TUI at (\S+) \(owner token: (\S+)\)/.exec(tui.output()) ?? [];
		const client = createHost<BridgePrincipal>({ onError: (error) => console.error("tui client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
			headers: { authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}` },
		} as unknown as string[]);
		client.connect(webSocketLink(socket as never), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
		const view = await client.get(OttoView, {}, BACKGROUND_CONTEXT);
		try {
			await overChord(port, async (conversation) => {
				expect(await sayImage(conversation, SMALL, "for the desk")).toEqual({ result: "said" });
				await answerTo(conversation, "for the desk");
			});
			const drawn = () =>
				screen(
					{ live: true, reach: view.reach.value, entries: view.entries.value, answering: false, answer: "", input: "" },
					{ columns: 100, rows: 40 },
				);
			const deadline = Date.now() + 20_000;
			while (!drawn().includes("you  [image] for the desk")) {
				if (Date.now() > deadline) throw new Error(`timed out; the TUI:\n${drawn().join("\n")}`);
				await sleep(50);
			}
		} finally {
			view.release();
			await client.close(BACKGROUND_CONTEXT);
			tui.kill();
		}
	});

	it("lets the page show `blob:` images, and changes nothing for the service worker", async () => {
		const images = async (path: string) => {
			const response = await fetch(`http://127.0.0.1:${port}${path}`);
			expect(response.status).toBe(200);
			const policy = response.headers.get("content-security-policy") ?? "";
			return policy.split("; ").filter((directive) => /^img-src|blob:/.test(directive));
		};
		expect(await images("/")).toEqual(["img-src 'self' blob:"]);
		expect(await images("/sw.js")).toEqual(["img-src 'self' data:"]);
	});
});

describe("an image said to an Otto whose model can't take images", () => {
	it("is refused, naming the model, and the model isn't asked", async () => {
		const port = await freePort();
		const host = await startHost(port, tempDir("otto-e2e-image-"), "faux/blind");
		try {
			await overChord(port, async (conversation) => {
				expect(await sayImage(conversation, SMALL, "what is this?")).toEqual({
					result: "model_cannot_see",
					model: "faux/blind",
					message: expect.stringContaining("can't look at images"),
				});
				await sleep(500);
				expect(conversation.entries.value).toEqual([]);
				expect(conversation.images.value).toEqual([]);
				const calls = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()).modelCalls;
				expect(await calls()).toBe(0);
				// The model does answer words, and is counted then.
				await conversation.say({ text: "hello", waitForAnswer: true }, BACKGROUND_CONTEXT);
				expect(await calls()).toBe(1);
			});
		} finally {
			host.kill();
		}
	});
});

describe("an image said to an Otto on a real model", () => {
	afterEach(() => {
		for (const child of children) child.kill();
	});

	// biome-ignore lint/suspicious/noExplicitAny: the provider's request, read loosely.
	type Body = any;
	it.each<[string, () => Promise<FakeModels>, Record<string, string>, string, (body: Body) => unknown[], object]>([
		[
			"anthropic/claude-sonnet-5-5",
			startFakeAnthropic,
			{ ANTHROPIC_API_KEY: "sk-ant-api03-TEST" },
			"OTTO_ANTHROPIC_API_URL",
			(body) => body.messages,
			{ type: "image", source: { type: "base64", media_type: "TYPE", data: "DATA" } },
		],
		[
			"openai/gpt-6.2-sol",
			startFakeOpenAI,
			{ OPENAI_API_KEY: "sk-proj-TEST" },
			"OTTO_OPENAI_API_URL",
			(body) => body.input,
			{ type: "input_image", image_url: "data:TYPE;base64,DATA" },
		],
	])(
		"reaches the provider of %s beside its note, and nobody else",
		async (model, startFake, key, urlSetting, messagesOf, block) => {
			const [fake, github, factory] = await Promise.all([startFake(), startFakeGitHub(), startFakeFactory()]);
			const port = await freePort();
			const proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
			stops.push(fake.stop, github.stop, factory.stop, proxy.stop);
			await startHost(port, tempDir("otto-e2e-image-"), model, {
				...key,
				[urlSetting]: fake.url,
				OTTO_GITHUB_API_URL: github.url,
				OTTO_GITHUB_TOKEN: "github_pat_11TEST0000000secretSECRETsecret_abcdefghijklmnopqrstuvwxyz0123",
			});
			const bridge = start({
				name: "otto link",
				args: [cli, "link"],
				env: {
					OTTO_HOME: tempDir("otto-"),
					OTTO_URL: proxy.url,
					OTTO_FACTORY_URL: factory.url,
					OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
				},
				cwd: tempDir("otto-project-"),
			});
			children.push(bridge);
			await bridge.until("linked to Otto");

			// With the image in its context, Otto reads GitHub and, over the bridge's link, the factory.
			fake.script(
				{ tool: "github_issue", args: { ref: "geut/otto#20" } },
				{ tool: "factory_status", args: {} },
				{ text: "It shows a failed build." },
			);
			const note = "what failed in this screenshot?";
			const stored = await overChord(port, async (conversation) => {
				expect(await sayImage(conversation, LARGE, note)).toEqual({ result: "said" });
				const { line, answer } = await answerTo(conversation, note);
				expect(answer).toBe("It shows a failed build.");
				return readBack(conversation, line);
			});

			// The provider got the note and, in the same message, the image as Otto keeps it: in each of the run's requests.
			const image = JSON.parse(
				JSON.stringify(block).replace("TYPE", stored.type).replace("DATA", base64(stored.image)),
			) as object;
			expect(fake.requests).toHaveLength(3);
			for (const { body } of fake.requests) {
				const messages = messagesOf(body) as Array<{ role?: string; content?: Array<{ text?: string }> }>;
				const said = messages.filter(
					({ role, content }) => role === "user" && Array.isArray(content) && content.some(({ text }) => text === note),
				);
				expect(said).toHaveLength(1);
				// Not `toContainEqual`: its failure would print the image.
				const found = said[0]?.content?.filter((part) =>
					Object.entries(image).every(
						([name, value]) => JSON.stringify((part as Record<string, unknown>)[name]) === JSON.stringify(value),
					),
				);
				expect(found?.length).toBe(1);
			}

			// Both reads were made, and neither they nor anything else on the bridge's link held any of the image.
			expect(github.requests.length).toBeGreaterThan(0);
			expect(factory.reads.length).toBeGreaterThan(0);
			expect(proxy.fromOtto.some((frame) => frame.includes('"type":"read"'))).toBe(true);
			const holds = (sent: unknown, of: Uint8Array) => pieces(of).some((piece) => JSON.stringify(sent).includes(piece));
			expect(holds(fake.requests, stored.image)).toBe(true);
			for (const sent of [github.requests, factory.requests, proxy.fromOtto, proxy.fromBridge]) {
				expect(holds(sent, stored.image) || holds(sent, LARGE)).toBe(false);
			}
			// Nor raw: only a laptop session sends binary frames there, and none was opened. Counts, so a failure prints no image.
			const { fromOtto, fromBridge } = proxy.binary;
			expect({ fromOtto: fromOtto.length, fromBridge: fromBridge.length }).toEqual({ fromOtto: 0, fromBridge: 0 });
		},
	);
});
