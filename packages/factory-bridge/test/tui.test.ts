import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	defineFacet,
	evolve,
	type Link,
	memoryLinkPair,
	remote,
	type WebSocketLike,
	webSocketLink,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { Otto, toSayId } from "@otto/core";
import {
	Conversation,
	conversationMethods,
	conversationState,
	needsYouState,
	OttoHost,
	type OttoPrincipal,
	runningToolsState,
	withImageMarker,
} from "@otto/core/conversation";
import { ECHO_MODEL, echoModels, type ScriptedToolCall } from "@otto/core/testing";
import stringWidth from "string-width";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { ensureTuiNode } from "../src/tui/node.ts";
import { createPrompt } from "../src/tui/prompt.ts";
import { SaidLines } from "../src/tui/said.ts";
import { screen } from "../src/tui/screen.ts";
import { chordUrl, dialOtto, serveTui } from "../src/tui/serve.ts";
import { type BridgePrincipal, BridgeServer, OttoView, reachState } from "../src/tui/v1.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0).reverse()) await run();
});

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});

async function until<T>(read: () => T, check: (value: T) => boolean, ms = 10_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = read();
		if (check(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Simulate a deployment without the name facet: it serves the Conversation alone. */
async function olderOtto() {
	const said: string[] = [];
	const textOnly = {
		state: { entries: (lines: Parameters<typeof withImageMarker>[0][]) => lines.map(withImageMarker) },
	};
	const facet = defineFacet<OttoPrincipal>((host) => {
		host.serve(
			Conversation,
			(_params, _principal, self) => {
				const at = self.writable(0);
				return {
					entries: self.derive([at], () => [{ id: "1", who: "otto" as const, text: "from an older Otto" }]),
					answering: self.derive([at], () => false),
					answer: self.derive([at], () => ""),
					needsYou: self.derive([at], () => []),
					runningTools: self.derive([at], () => []),
					gatedCalls: self.derive([at], () => []),
					needsYouAsked: self.derive([at], () => []),
					answerNeedsYou: async () => ({ result: "not_found" as const }),
					dismissNeedsYou: async () => [],
					needsYouStatus: async () => [],
					images: self.derive([at], () => []),
					sayImage: async () => ({ result: "said" as const }),
					readImage: async () => ({ result: "not_found" as const }),
					say: async ({ text }) => {
						said.push(text);
						return null;
					},
					ask: async () => ({ kind: "answer" as const, text: "" }),
				};
			},
			{ accepts: { 1: textOnly, 2: textOnly } },
		);
	});
	const old = createHost<OttoPrincipal>({
		address: OttoHost(),
		principal: { kind: "otto" },
		onError: () => {},
	});
	await old.load([{ name: "otto.conversation", facet }], context);
	cleanup.push(() => old.close(context));
	return { old, said };
}

/** Otto serving its Conversation in this process, and a dial that links to it over memory, counting open links. */
async function ottoInMemory(models: Parameters<typeof echoModels>[0] = { tokensPerSecond: 20 }) {
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(models),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		images: await createNodePiImages({ worker: false }),
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: () => {} });
	cleanup.push(() => server.close(context));
	const links = { opened: 0, open: 0 };
	// Otto's reachability, as the test plays it: `stop` drops every open link and refuses dials until `start`.
	let up = true;
	const openLinks = new Set<Link>();
	const reachable = {
		stop: () => {
			up = false;
			for (const link of openLinks) link.close();
		},
		start: () => {
			up = true;
		},
	};
	const dial = () => {
		links.opened++;
		if (!up) {
			// As a socket refused: it closes at once, never having linked.
			const [near] = memoryLinkPair();
			near.close();
			return { link: near, closed: Promise.resolve(), close: () => {} };
		}
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind: "owner" } }, context);
		links.open++;
		let resolve!: () => void;
		const closed = new Promise<void>((done) => (resolve = done));
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			links.open--;
			openLinks.delete(link);
			resolve();
		};
		// The bridge's host owns the link's one close listener; this end notes the close itself.
		const link: Link = {
			send: (message) => near.send(message),
			onMessage: (listener) => near.onMessage(listener),
			onClose: (listener) =>
				near.onClose(() => {
					end();
					listener();
				}),
			close: () => {
				near.close();
				end();
			},
		};
		openLinks.add(link);
		return { link, closed, close: () => link.close() };
	};
	return { otto, server, dial, links, reachable };
}

/** A Chord client on the bridge's `/chord` with the owner token, as Chord's TUI launcher relays for its sandbox. */
async function tuiClient(url: string, tokenFile: string, contract: typeof OttoView = OttoView) {
	const token = readFileSync(tokenFile, "utf8").trim();
	const client = createHost<BridgePrincipal>({ onError: () => {} });
	await client.load([], context);
	cleanup.push(() => client.close(context));
	const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
		headers: { authorization: `Bearer ${token}` },
	} as unknown as string[]);
	client.connect(webSocketLink(socket), { principal: { kind: "server" } }, context);
	const view = await client.get(contract, {}, context);
	cleanup.push(() => view.release());
	return view;
}

/** "unsure <topic>" makes the scripted model ask the owner about <topic>, with two options. */
const ASK: ScriptedToolCall = {
	line: /^unsure/,
	tool: "ask_owner",
	args: (line) => {
		const topic = line.slice("unsure ".length);
		return {
			decision: `What to do about ${topic}?`,
			options: [`Merge ${topic}`, `Wait on ${topic}`],
			reasoning: `I lean to waiting on ${topic}: its tests are flaky.`,
		};
	},
};

describe("otto tui's served side", () => {
	it("shows each Needs you and the open ones, keeps them while Otto can't be reached, and answers one", async () => {
		const { otto, dial, reachable } = await ottoInMemory({ toolCalls: [ASK] });
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		expect(view.needsYou.value).toEqual([]);
		await view.say({ text: "unsure PR 7", waitForAnswer: true }, context);
		const [item] = await until(
			() => view.needsYou.value,
			(items) => items.length === 1,
		);
		const id = item?.id ?? "";
		expect(item).toEqual({
			id,
			decision: "What to do about PR 7?",
			options: ["Merge PR 7", "Wait on PR 7"],
			reasoning: "I lean to waiting on PR 7: its tests are flaky.",
		});
		const asked = [
			`otto: [Needs you ${id}: "What to do about PR 7?"]`,
			'1. "Merge PR 7"',
			'2. "Wait on PR 7"',
			`Otto's reasoning: "I lean to waiting on PR 7: its tests are flaky."`,
			`Answer with /answer ${id} <option number or your own words>.`,
		].join("\n");
		await until(lines, (seen) => seen.includes(asked));

		// Otto out of reach: the last known items stay, as the entries do.
		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		expect(view.needsYou.value.map((open) => open.id)).toEqual([id]);
		reachable.start();
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);

		// Answered from the TUI like any line: Otto carries on, the item leaves the open list, its line stays.
		await view.say({ text: `/answer ${id} 2`, waitForAnswer: true }, context);
		await until(lines, (seen) => seen.includes(`otto: Carrying on with Needs you ${id}: option 2, "Wait on PR 7"`));
		await until(
			() => view.needsYou.value,
			(items) => items.length === 0,
		);
		expect(lines()).toContain(asked);
		expect(await otto.needsYou()).toEqual([]);
	});

	it("shows a line that carries an image with a marker before its note, also in the pane", async () => {
		const { otto, dial } = await ottoInMemory({});
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		const image = new Uint8Array(readFileSync(new URL("../../core/test/fixtures/screenshot.png", import.meta.url)));
		const settled = (count: number) =>
			until(
				() => view.entries.value,
				(lines) => lines.length === count,
			);
		await otto.sayImage({ image, type: "image/png", requestId: "alone" });
		await settled(2);
		await otto.sayImage({ image, type: "image/png", note: "what failed?", requestId: "noted" });
		const entries = await settled(4);
		expect(entries.filter(({ who }) => who === "owner").map(({ text }) => text)).toEqual([
			"[image]",
			"[image] what failed?",
		]);
		const drawn = screen(
			{ live: true, reach: view.reach.value, entries, answering: false, answer: "", input: "" },
			{ columns: 100, rows: 24 },
		);
		expect(drawn.filter((row) => row.startsWith("you "))).toEqual(["you  [image]", "you  [image] what failed?"]);
	});

	it("shows an audit reply taller than the pane in full, a page at a time", async () => {
		const content = Array.from({ length: 400 }, (_, i) => `w${String(i).padStart(3, "0")}`).join(" ");
		const { otto, dial } = await ottoInMemory({
			toolCalls: [{ line: /^write it/, tool: "write", args: () => ({ path: "a.txt", content }) }],
		});
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await view.say({ text: "write it", waitForAnswer: true }, context);
		const id = (await otto.auditRecords({ limit: 1 }))[0]?.id;
		// As `main.ts` wires them.
		const prompt = createPrompt(
			(text) => view.say({ text, waitForAnswer: true }, context),
			() => {},
			() => {},
		);
		const draw = () => {
			prompt.onEntries(view.entries.value);
			return screen(
				{
					live: true,
					reach: view.reach.value,
					entries: view.entries.value,
					answering: false,
					answer: "",
					needsYou: view.needsYou.value,
					...prompt.state,
				},
				{ columns: 80, rows: 24 },
			);
		};
		draw();
		prompt.onInput(`/audit ${id}\r`);
		const pages = [await until(draw, (lines) => lines.at(-2)?.startsWith("Page 1 of ") === true)];
		while (pages.at(-1)?.at(-2)?.endsWith("Enter for more")) {
			prompt.onInput("\r");
			pages.push(draw());
		}
		expect(pages.length).toBeGreaterThan(1);
		for (const page of pages) expect(page.length).toBeLessThanOrEqual(24);
		// The pages' rows, joined, are the whole reply: the header and the open Needs you are above, where it is below.
		const read = pages.flatMap((page) => page.slice(4, -2)).map((row) => row.slice(5));
		const reply = view.entries.value.at(-1)?.text ?? "";
		expect(reply).toContain(content);
		expect(pages[0]?.[4]).toBe(`otto Audit record ${id}`);
		expect(read.join("")).toBe(reply.replaceAll("\n", ""));
		// Enter on the last page goes back to the Conversation.
		prompt.onInput("\r");
		expect(draw().at(-2)).not.toContain("Page");
	});

	it("shows a /factory reply taller than the pane in full, a page at a time, each with how fresh it is", async () => {
		const { otto, dial } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		const tickets = Array.from({ length: 50 }, (_, i) => ({
			key: `geut-otto-${100 + i}-0badc0de`,
			displayRef: `geut/otto#${100 + i}`,
			title: `Ticket ${100 + i}`,
			stage: "work",
			status: "queued",
			statusReason: null,
			needsUser: false,
			progress: { done: 0, total: 1, current: null },
			updatedAt: "2026-12-18T09:00:00.000Z",
			issue: `https://github.com/geut/otto/issues/${100 + i}`,
			waiting: null,
		}));
		otto.setFactoryReachable(true);
		await otto.refreshView({ readAt: Date.now(), tickets, agents: [] });
		for (const fresh of [/^otto The factory as of \d\d:\d\d UTC \(/, /^otto \[Not live: no factory bridge is linked/]) {
			// As `main.ts` wires them.
			const prompt = createPrompt(
				(text) => view.say({ text, waitForAnswer: true }, context),
				() => {},
				() => {},
			);
			const draw = () => {
				prompt.onEntries(view.entries.value);
				return screen(
					{
						live: true,
						reach: view.reach.value,
						entries: view.entries.value,
						answering: false,
						answer: "",
						needsYou: view.needsYou.value,
						...prompt.state,
					},
					{ columns: 80, rows: 24 },
				);
			};
			draw();
			prompt.onInput("/factory\r");
			const pages = [await until(draw, (lines) => lines.at(-2)?.startsWith("Page 1 of ") === true)];
			while (pages.at(-1)?.at(-2)?.endsWith("Enter for more")) {
				prompt.onInput("\r");
				pages.push(draw());
			}
			expect(pages.length).toBeGreaterThan(4);
			const reply = view.entries.value.at(-1)?.text ?? "";
			for (const page of pages) {
				expect(page.length).toBeLessThanOrEqual(24);
				expect(page[2]).toMatch(fresh);
				// The pane wraps anywhere, also within a word.
				expect(page.join("").replace(/\s/g, "")).toContain((reply.split("\n")[0] ?? "?").replace(/\s/g, ""));
			}
			const rows = pages.flat();
			for (const { displayRef, issue } of tickets) {
				expect(rows.filter((row) => row.includes(`- ${displayRef} `))).toHaveLength(1);
				expect(rows.filter((row) => row.includes(`](${issue})`))).toHaveLength(1);
			}
			// Enter on the last page goes back to the Conversation, where the reply's end keeps how fresh it is too.
			prompt.onInput("\r");
			const back = draw();
			expect(back.at(-2)).not.toContain("Page");
			expect(back[2]).toMatch(fresh);
			otto.setFactoryReachable(false);
		}
	});

	it("re-exposes Otto's Conversation to the TUI, answers streaming, and links only while it runs", async () => {
		const { otto, dial, links } = await ottoInMemory();
		await otto.say({ sayId: toSayId("s1"), text: "before the tui" });
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: (error) => console.error(error) });
		let closed = false;
		cleanup.push(() => (closed ? undefined : server.close()));
		expect(links).toEqual({ opened: 1, open: 1 });

		const view = await tuiClient(server.url, server.ownerTokenFile);
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		await until(lines, (seen) => seen.includes('otto: heard "before the tui" (line 1)'));

		const partials: string[] = [];
		const watch = await view.answer.watch(context);
		watch.start(async (call) => {
			if (call.kind === "value" && call.value) partials.push(call.value);
		});
		await view.say({ text: "said in the tui, long enough to stream" }, context);
		const full = 'heard "said in the tui, long enough to stream" (line 2)';
		await until(lines, (seen) => seen.includes(`otto: ${full}`));
		await watch.stop();
		expect(partials.filter((partial) => partial !== full && full.startsWith(partial)).length).toBeGreaterThanOrEqual(2);

		// A line said through `otto say` shows in the TUI, and counts the TUI's line.
		expect(await otto.say({ sayId: toSayId("s3"), text: "after" })).toEqual({
			kind: "answer",
			text: 'heard "after" (line 3)',
		});
		await until(lines, (seen) => seen.includes('otto: heard "after" (line 3)'));

		await server.close();
		closed = true;
		expect(links).toEqual({ opened: 1, open: 0 });
	});

	it("still serves a client built for the view's earlier versions, and hides the running tools from it", async () => {
		const { dial } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const ViewV1 = remote("otto.bridge.view", {
			version: 1,
			params: {},
			hostAddress: () => BridgeServer(),
			state: { ...conversationState, reach: reachState },
			methods: conversationMethods,
		});
		const ViewV2 = evolve(ViewV1, (e) => e.addState("needsYou", needsYouState));
		const ViewV3 = evolve(ViewV2, (e) => e.addState("runningTools", runningToolsState));
		for (const [i, contract] of [ViewV1, ViewV2, ViewV3].entries()) {
			const view = await tuiClient(server.url, server.ownerTokenFile, contract as unknown as typeof OttoView);
			await until(
				() => view.reach.value.state,
				(state) => state === "up",
			);
			await view.say({ text: `from view ${i + 1}`, waitForAnswer: true }, context);
			await until(
				() => view.entries.value.map((line) => line.text),
				(texts) => texts.includes(`heard "from view ${i + 1}" (line ${i + 1})`),
			);
			expect("runningTools" in view).toBe(contract === ViewV3);
			expect("name" in view).toBe(false);
		}
	});

	it("shows the name the owner gives Otto, live, and keeps it while Otto can't be reached", async () => {
		const { dial, reachable } = await ottoInMemory({});
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		expect(view.name.value).toBe("Otto");
		await view.say({ text: "/character name Ada", waitForAnswer: true }, context);
		await until(
			() => view.name.value,
			(name) => name === "Ada",
		);
		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		expect(view.name.value).toBe("Ada");
	});

	it('works with an object that doesn\'t serve the name yet, showing "Otto"', async () => {
		const { old, said } = await olderOtto();
		let dials = 0;
		const dial = () => {
			dials++;
			const [link, far] = memoryLinkPair();
			old.accept(far, { principal: { kind: "owner" } }, context);
			return { link, closed: new Promise<void>(() => {}), close: () => link.close() };
		};
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const errors: string[] = [];
		const server = await serveTui({ dataDir, dial, onError: (error) => errors.push(error) });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.entries.value.length,
			(n) => n === 1,
		);
		await view.say({ text: "hi" }, context);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(said).toEqual(["hi"]);
		expect(view.reach.value.state).toBe("up");
		expect(view.name.value).toBe("Otto");
		expect(dials).toBe(1);
		expect(errors).toEqual([]);
	});

	it('says "Otto" again once relinked to an object that doesn\'t serve the name, and the name once one does', async () => {
		const { dial: dialNew, reachable } = await ottoInMemory({});
		const { old } = await olderOtto();
		const olds = new Set<() => void>();
		let to: "new" | "old" = "new";
		const dial = () => {
			if (to === "new") return dialNew();
			const [link, far] = memoryLinkPair();
			old.accept(far, { principal: { kind: "owner" } }, context);
			let end!: () => void;
			const closed = new Promise<void>((resolve) => (end = resolve));
			const close = () => {
				link.close();
				end();
			};
			olds.add(close);
			return { link, closed, close };
		};
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		const reaches = (state: string) =>
			until(
				() => view.reach.value.state,
				(seen) => seen === state,
			);
		const named = (name: string) =>
			until(
				() => view.name.value,
				(seen) => seen === name,
			);
		await reaches("up");
		await view.say({ text: "/character name Ada", waitForAnswer: true }, context);
		await named("Ada");

		// Out of reach: the last name stays.
		reachable.stop();
		await reaches("down");
		expect(view.name.value).toBe("Ada");

		// Rolled back: live again, without the name.
		to = "old";
		await reaches("up");
		await named("Otto");

		// Deployed again: the same name as before the rollback.
		reachable.start();
		to = "new";
		for (const close of olds) close();
		await named("Ada");
		expect(view.reach.value.state).toBe("up");
	});

	it("leaves nothing listening when linking to Otto throws", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const port = await freePort();
		await expect(
			serveTui({
				dataDir,
				port,
				dial: () => {
					throw new SyntaxError("The URL's scheme must be either 'http', 'https', 'ws', or 'wss'.");
				},
				onError: () => {},
			}),
		).rejects.toThrow(/scheme/);
		// The port is free again: the app server closed.
		await new Promise<void>((resolve, reject) => {
			const probe = createServer().once("error", reject);
			probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
		});
	});

	it("closes the server and its link to Otto when the terminal bundle doesn't build", async () => {
		const { dial, links } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const port = await freePort();
		const errors: string[] = [];
		// Chord builds the bundle in a child process it forks with this environment: this makes that child die.
		const saved = process.env.NODE_OPTIONS;
		process.env.NODE_OPTIONS = "--import=data:text/javascript,process.exit(7)";
		try {
			const server = await serveTui({ dataDir, port, dial, onError: (error) => errors.push(error) });
			await expect(server.ready).rejects.toThrow(/terminal bundle for the TUI did not build/);
		} finally {
			if (saved === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = saved;
		}
		expect(errors.join("\n")).toMatch(/base_build/);
		expect(links).toEqual({ opened: 1, open: 0 });
		await new Promise<void>((resolve, reject) => {
			const probe = createServer().once("error", reject);
			probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
		});
	});

	it("says when Otto can't be reached and since when, dials again, and is live again with what was said meanwhile", async () => {
		const { otto, dial, links, reachable } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const reaches: string[] = [];
		const server = await serveTui({
			dataDir,
			dial,
			retryMinMs: 20,
			retryMaxMs: 100,
			onError: (error) => console.error(error),
			onReach: (reach) => reaches.push(reach.state),
		});
		let closed = false;
		cleanup.push(() => (closed ? undefined : server.close()));
		const view = await tuiClient(server.url, server.ownerTokenFile);
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		await view.say({ text: "first" }, context);
		await until(lines, (seen) => seen.includes('otto: heard "first" (line 1)'));

		// Otto stops: the view stays live with the last lines, and says since when Otto can't be reached.
		const stoppedAt = Date.now();
		reachable.stop();
		const down = await until(
			() => view.reach.value,
			(reach) => reach.state === "down",
		);
		expect(down.since).toBeGreaterThanOrEqual(stoppedAt);
		expect(view.state.value.kind).toBe("live");
		expect(lines()).toContain('otto: heard "first" (line 1)');

		// A line typed meanwhile fails at once, rather than waiting silently.
		await expect(view.say({ text: "typed while down" }, context)).rejects.toThrow(/Otto can't be reached/);
		// Meanwhile `otto say` goes on (through the bridge's own link, here straight to Otto).
		await otto.say({ sayId: toSayId("m"), text: "said meanwhile" });
		// The bridge keeps dialing while Otto is away.
		const dials = links.opened;
		await until(
			() => links.opened,
			(opened) => opened >= dials + 2,
		);
		expect(view.reach.value).toEqual(down);

		// Otto comes back: live again without restarting, with what was said meanwhile.
		reachable.start();
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		await until(lines, (seen) => seen.includes('otto: heard "said meanwhile" (line 2)'));
		expect(lines()).not.toContain("owner: typed while down");
		await view.say({ text: "back" }, context);
		await until(lines, (seen) => seen.includes('otto: heard "back" (line 3)'));
		expect(reaches).toEqual(["up", "down", "up"]);

		// The TUI exits: no link stays open, and no dial follows.
		await server.close();
		closed = true;
		expect(links.open).toBe(0);
		const after = links.opened;
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(links.opened).toBe(after);
	});

	it("opens while Otto can't be reached, says so, and is live once Otto answers", async () => {
		const { dial, reachable } = await ottoInMemory();
		reachable.stop();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		await expect(view.say({ text: "anyone?" }, context)).rejects.toThrow(/Otto can't be reached/);
		reachable.start();
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		await view.say({ text: "there you are" }, context);
		await until(
			() => view.entries.value.map((line) => line.text),
			(seen) => seen.includes('heard "there you are" (line 1)'),
		);
	});

	it("fails a line whose answer the drop cut off, after Otto took it and its answer began", async () => {
		const { dial, reachable } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		// What the terminal entry does: note the lines seen, say, and track the line once Otto took it.
		const said = new SaidLines();
		const text = "slow, cut off while you answer";
		const submission = said.saying(text, view.entries.value);
		await view.say({ text }, context);
		said.took(submission);
		// Otto took the line and its answer is streaming: nothing failed yet.
		await until(
			() => view.answer.value,
			(answer) => answer !== "",
			10_000,
		);
		expect(said.update(view.entries.value, view.reach.value.state)).toEqual([]);

		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		// The drop cut the answer off: the line shows as failed, once.
		expect(said.update(view.entries.value, view.reach.value.state)).toEqual([text]);
		expect(said.update(view.entries.value, view.reach.value.state)).toEqual([]);
		const shown = screen(
			{
				live: true,
				reach: view.reach.value,
				entries: view.entries.value,
				answering: view.answering.value,
				answer: view.answer.value,
				input: "",
				note: `Not answered: "${text}": Otto can't be reached`,
			},
			{ columns: 80, rows: 20 },
		);
		expect(shown[0]).toMatch(/Otto can't be reached since/);
		expect(shown.at(-2)).toBe(`Not answered: "${text}": Otto can't be reached`);
	}, 20_000);

	it("doesn't fail a line once its answer is in the Conversation", () => {
		const said = new SaidLines();
		const before = [{ id: "1", who: "owner" as const, text: "hi" }];
		said.took(said.saying("hi", before));
		const after = [
			...before,
			{ id: "2", who: "otto" as const, text: "heard hi" },
			{ id: "3", who: "owner" as const, text: "hi" },
			{ id: "4", who: "otto" as const, text: "heard hi again" },
		];
		expect(said.update(after, "up")).toEqual([]);
		expect(said.update(after, "down")).toEqual([]);
	});

	it("tells two identical lines apart: the second fails when a drop cuts its answer off", () => {
		const said = new SaidLines();
		// Both said at once (one paste), before either is in the Conversation.
		const first = said.saying("hi", []);
		const second = said.saying("hi", []);
		said.took(first);
		said.took(second);
		const answeredFirst = [
			{ id: "1", who: "owner" as const, text: "hi" },
			{ id: "2", who: "otto" as const, text: "heard hi" },
			{ id: "3", who: "owner" as const, text: "hi" },
		];
		expect(said.update(answeredFirst, "up")).toEqual([]);
		expect(said.update(answeredFirst, "down")).toEqual(["hi"]);
		// The same, with the second line not even placed yet when Otto went away.
		const again = new SaidLines();
		again.took(again.saying("hi", []));
		again.took(again.saying("hi", []));
		expect(again.update(answeredFirst.slice(0, 2), "down")).toEqual(["hi"]);
	});

	it("does not count an identical CLI say's answer as the TUI submission's answer", async () => {
		const { otto, dial, reachable } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);

		const text = "same text from CLI and TUI";
		const cliReply = otto.say({ sayId: toSayId("cli"), text });
		const tuiReply = view.say({ text, waitForAnswer: true }, context).then(
			() => ({ answered: true }),
			() => ({ answered: false }),
		);
		expect(await cliReply).toEqual({ kind: "answer", text: `heard "${text}" (line 1)` });
		await until(
			() => view.entries.value,
			(lines) => lines.length === 3,
		);
		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		expect(await tuiReply).toEqual({ answered: false });
	}, 20_000);

	it("keeps both pending failures visible on the final screen after one disconnect", async () => {
		const { dial, reachable } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);

		let rendered: string[] = [];
		const draw = () => {
			rendered = screen(
				{
					live: true,
					entries: view.entries.value,
					answering: view.answering.value,
					answer: view.answer.value,
					reach: view.reach.value,
					...prompt.state,
				},
				{ columns: 40, rows: 12, time: () => "12:34" },
			);
		};
		const prompt = createPrompt(
			(text) => view.say({ text, waitForAnswer: true }, context),
			draw,
			() => {},
		);
		prompt.onInput("first line, long enough to keep streaming\r");
		await until(() => view.answering.value, Boolean);
		prompt.onInput("second line\r");
		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		await until(
			() => rendered,
			(lines) => lines.filter((line) => line.startsWith("Say failed:")).length === 2,
		);
		draw();
		expect(rendered.join("\n")).toContain('Say failed: "first line');
		expect(rendered.join("\n")).toContain('Say failed: "second line"');
		expect(rendered.join("")).toContain("Otto can't be reached since 12:34");
		expect(rendered.length).toBeLessThanOrEqual(12);
	}, 20_000);

	it("fails the second of two identical lines whose answer the drop cut off, after the first was answered", async () => {
		const { dial, reachable } = await ottoInMemory();
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const server = await serveTui({ dataDir, dial, retryMinMs: 20, retryMaxMs: 100, onError: () => {} });
		cleanup.push(() => server.close());
		const view = await tuiClient(server.url, server.ownerTokenFile);
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		const said = new SaidLines();
		const text = "slow twice";
		// Two identical lines said at once, as a paste of two lines does: the same Conversation seen for both.
		const ids = [said.saying(text, view.entries.value), said.saying(text, view.entries.value)];
		await Promise.all(ids.map((id) => view.say({ text }, context).then(() => said.took(id))));
		const update = () => said.update(view.entries.value, view.reach.value.state);
		// The first is answered; the second line's answer is streaming.
		await until(
			() => view.entries.value.filter((line) => line.who === "otto").length,
			(answers) => answers === 1,
			15_000,
		);
		expect(update()).toEqual([]);
		await until(
			() => view.answer.value,
			(answer) => answer !== "",
			10_000,
		);
		expect(view.entries.value.filter((line) => line.who === "owner" && line.text === text)).toHaveLength(2);
		expect(update()).toEqual([]);

		reachable.stop();
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		expect(update()).toEqual([text]);
	}, 30_000);

	it("tears down a link whose peer stops answering without closing it, dials again, and exits", async () => {
		const { otto, server: ottoServer } = await ottoInMemory();
		// Otto's endpoint over a real WebSocket. `stalled`: it takes the connection, then never answers or closes it, as a
		// peer that hung (no pong, no Chord frame, TCP left open).
		let stalled = true;
		const peers = new Set<WsSocket>();
		const endpoint = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
		await new Promise<void>((resolve) => endpoint.on("listening", resolve));
		cleanup.push(
			() =>
				new Promise<void>((resolve) => {
					for (const peer of endpoint.clients) peer.terminate();
					endpoint.close(() => resolve());
				}),
		);
		const stall = (peer: WsSocket) => {
			peer._socket.pause();
			peer.send = () => {};
		};
		endpoint.on("connection", (peer) => {
			peers.add(peer);
			if (stalled) return stall(peer);
			ottoServer.accept(webSocketLink(peer as unknown as WebSocketLike), { principal: { kind: "owner" } }, context);
		});
		const url = `ws://127.0.0.1:${endpoint.address().port}/chord`;
		const dataDir = mkdtempSync(join(tmpdir(), "otto-tui-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const tui = await serveTui({
			dataDir,
			dial: () => dialOtto(url, { pingEveryMs: 50, deadAfterMs: 300, closeWithinMs: 200 }),
			retryMinMs: 20,
			retryMaxMs: 100,
			onError: () => {},
		});
		let closed = false;
		cleanup.push(() => (closed ? undefined : tui.close()));
		const view = await tuiClient(tui.url, tui.ownerTokenFile);

		// At start, the hung peer is given up on: the TUI says Otto can't be reached, and the bridge dials again.
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		await until(
			() => peers.size,
			(size) => size >= 3,
		);

		// Otto answers again: live.
		stalled = false;
		await until(
			() => view.reach.value.state,
			(state) => state === "up",
		);
		await otto.say({ sayId: toSayId("w"), text: "over ws" });
		await until(
			() => view.entries.value.map((line) => line.text),
			(seen) => seen.includes('heard "over ws" (line 1)'),
		);

		// Otto hangs on the live link: torn down and dialed again, not left showing the last lines as live.
		stalled = true;
		for (const peer of peers) stall(peer);
		const dials = peers.size;
		await until(
			() => view.reach.value.state,
			(state) => state === "down",
		);
		await until(
			() => peers.size,
			(size) => size >= dials + 2,
		);

		// The TUI exits with a hung peer: the close is bounded, and nothing dials after it.
		const started = Date.now();
		await tui.close();
		closed = true;
		expect(Date.now() - started).toBeLessThan(2_000);
		const after = peers.size;
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(peers.size).toBe(after);
	}, 20_000);

	it("derives Otto's Chord endpoint from its bridge endpoint", () => {
		expect(chordUrl("ws://localhost:8787/bridge")).toBe("ws://localhost:8787/chord");
		expect(chordUrl("wss://otto.example.com/bridge")).toBe("wss://otto.example.com/chord");
	});
});

describe("otto tui's Node", () => {
	it("needs Node 26.5.1 or later, and says which Node runs", () => {
		expect(() => ensureTuiNode("24.11.1")).toThrow(/needs Node 26\.5\.1 or later.*this is Node 24\.11\.1/);
		expect(() => ensureTuiNode("26.5.0")).toThrow(/26\.5\.1/);
		expect(() => ensureTuiNode("26.5.1")).not.toThrow();
		expect(() => ensureTuiNode("27.0.0")).not.toThrow();
	});
});

describe("the TUI's screen", () => {
	const up = { state: "up", since: 0 } as const;
	const base = { live: true, reach: up, entries: [], answering: false, answer: "", input: "", note: "" };

	it("shows the Conversation, the answer growing, and the prompt", () => {
		const lines = screen(
			{
				...base,
				entries: [
					{ id: "1", who: "owner", text: "hi" },
					{ id: "2", who: "otto", text: "hello" },
					{ id: "3", who: "owner", text: "and now?" },
				],
				answering: true,
				answer: "heard",
				input: "typing",
			},
			{ columns: 80, rows: 20 },
		);
		expect(lines).toEqual([
			"Otto · answering…",
			"",
			"you  hi",
			"otto hello",
			"you  and now?",
			"otto heard",
			"> typing",
		]);
	});

	it("names Otto as the owner did in the header and on its lines, the owner's lines aligned with them", () => {
		const entries = [
			{ id: "1", who: "owner", text: "hi" },
			{ id: "2", who: "otto", text: "hello\nthere" },
		] as const;
		const named = (name: string, columns = 80) =>
			screen({ ...base, entries, answering: true, answer: "well", name }, { columns, rows: 20 });
		expect(named("Ada")).toEqual(["Ada · answering…", "", "you  hi", "Ada  hello", "     there", "Ada  well", "> "]);
		expect(named("Jarvis").slice(0, 5)).toEqual([
			"Jarvis · answering…",
			"",
			"you    hi",
			"Jarvis hello",
			"       there",
		]);
		// Wide characters take two columns each.
		expect(named("アダ様").slice(2, 4)).toEqual(["you    hi", "アダ様 hello"]);
	});

	it("cuts a long name to fit its label, and the pane, and shows it literally", () => {
		const entries = [{ id: "1", who: "otto", text: "hello" }] as const;
		const name = "The Honourable Ada Lovelace, Esq";
		expect(screen({ ...base, entries, name }, { columns: 80, rows: 20 })).toEqual([
			name,
			"",
			"The Honoura… hello",
			"> ",
		]);
		const narrow = screen({ ...base, entries, name, reach: { state: "down", since: 0 } }, { columns: 20, rows: 20 });
		expect(narrow[0]).toBe("The Honourable Ada …");
		expect(narrow).toContain("The … hello");
		expect(narrow.join("").replaceAll(" ", "")).toContain("Ottocan'tbereached");
		for (const row of narrow) expect(stringWidth(row)).toBeLessThanOrEqual(20);
		const escaped = screen({ ...base, entries, name: "A\x1b[2J" }, { columns: 80, rows: 20 }).join("\n");
		expect(escaped).not.toContain("\x1b");
	});

	it("shows the tool Otto is running below the answer, with its output as literal text, only while Otto answers", () => {
		const state = {
			...base,
			entries: [{ id: "1", who: "owner" as const, text: "build it" }],
			answering: true,
			answer: "On it.",
			runningTools: [{ name: "bash", output: "\x1b[2J<b>one</b>\r\ntwo\n" }],
		};
		const size = { columns: 80, rows: 20 };
		const before = ["Otto · answering…", "", "you  build it", "otto On it."];
		const lines = screen(state, size);
		expect(lines).toEqual([...before, "     running bash", "     ^[[2J<b>one</b>", "     two", "> "]);
		expect(screen({ ...state, runningTools: [{ name: "bash", output: "" }] }, size)).toEqual([
			...before,
			"     running bash",
			"> ",
		]);
		expect(screen({ ...state, runningTools: [] }, size)).toEqual([...before, "> "]);
		// The last known output isn't shown as running when Otto can't be reached, or is done.
		expect(screen({ ...state, reach: { state: "down", since: 0 } }, size).join("\n")).not.toContain("two");
		expect(screen({ ...state, answering: false }, size).join("\n")).not.toContain("two");
	});

	it("shows the newest of a long tool output that fits, keeping the Conversation's newest lines in view", () => {
		const output = Array.from({ length: 500 }, (_, i) => `out ${i}\n`).join("");
		const entries = Array.from({ length: 30 }, (_, i) => ({ id: String(i), who: "owner" as const, text: `line ${i}` }));
		const state = { ...base, entries, answering: true, runningTools: [{ name: "bash", output }] };
		const lines = screen(state, { columns: 40, rows: 13 });
		expect(lines.length).toBe(13);
		expect(lines).toEqual([
			"Otto · answering…",
			"",
			...[26, 27, 28, 29].map((i) => `you  line ${i}`),
			"otto …",
			"     running bash",
			...[496, 497, 498, 499].map((i) => `     out ${i}`),
			"> ",
		]);
		// Two tools share the rows; a pane too short for both still never overflows.
		const two = { ...state, runningTools: [...state.runningTools, { name: "read", output: "" }] };
		for (let rows = 4; rows < 16; rows++) {
			expect(screen(two, { columns: 12, rows }).length).toBeLessThanOrEqual(rows);
		}
	});

	it("shows a /memory line and Otto's reply, one entry per line", () => {
		const reply = [
			"Otto's Memory, root Topic t0: 2 of 12 entries, 300 tokens in each request to the model.",
			'- t1 (topic): "Work"',
			'- f2 (fact): "Coffee"',
		].join("\n");
		const lines = screen(
			{
				...base,
				entries: [
					{ id: "1", who: "owner", text: "/memory" },
					{ id: "1:reply", who: "otto", text: reply },
				],
			},
			{ columns: 120, rows: 20 },
		);
		expect(lines).toEqual([
			"Otto",
			"",
			"you  /memory",
			"otto Otto's Memory, root Topic t0: 2 of 12 entries, 300 tokens in each request to the model.",
			'     - t1 (topic): "Work"',
			'     - f2 (fact): "Coffee"',
			"> ",
		]);
	});

	it("keeps the newest lines that fit, wraps long ones, and shows a failed say", () => {
		const entries = Array.from({ length: 10 }, (_, i) => ({ id: String(i), who: "owner" as const, text: `line ${i}` }));
		entries.push({ id: "x", who: "owner", text: "a".repeat(30) });
		const lines = screen({ ...base, entries, note: "Not said: gone" }, { columns: 20, rows: 7 });
		expect(lines).toEqual([
			"Otto",
			"",
			"you  line 9",
			`you  ${"a".repeat(15)}`,
			`     ${"a".repeat(15)}`,
			"Not said: gone",
			"> ",
		]);
	});

	it("keeps a Snapshot answer's label in view with its text when the answer is taller than the pane", () => {
		const label =
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of 14:02 UTC (12 minutes ago)).]";
		const answer = `${label}\n${Array.from({ length: 30 }, (_, i) => `ticket ${i} is in work right now`).join("\n")}`;
		const options = { columns: 40, rows: 12 };
		for (const input of [
			// Done: the newest entry.
			{
				...base,
				entries: [
					{ id: "1", who: "owner" as const, text: "what's running?" },
					{ id: "2", who: "otto" as const, text: answer },
				],
			},
			// Streaming.
			{ ...base, entries: [{ id: "1", who: "owner" as const, text: "what's running?" }], answering: true, answer },
		]) {
			const lines = screen(input, options);
			expect(lines).toHaveLength(options.rows);
			const body = lines.slice(2, -1);
			// The label's rows first, whole, then the answer's newest rows: never the text alone.
			const wrapped = screen(
				{ ...base, entries: [{ id: "x", who: "otto", text: label }] },
				{ columns: 40, rows: 40 },
			).slice(2, -1);
			expect(body.slice(0, wrapped.length)).toEqual(wrapped);
			expect(body.at(-1)).toBe("     ticket 29 is in work right now");
			expect(body).not.toContain("     ticket 0 is in work right now");
			expect(body.join("\n")).toContain("12 minutes ago");
			expect(lines.filter((line) => line.includes("[Not live"))).toHaveLength(1);
		}
		// A pane too short for the whole label shows it compacted to its age, and the newest text under it.
		const short5 = screen({ ...base, entries: [{ id: "2", who: "otto", text: answer }] }, { columns: 60, rows: 5 });
		expect(short5.slice(2, -1)).toEqual([
			"otto [Not live; Snapshot as of 14:02 UTC (12 minutes ago)]",
			"     ticket 29 is in work right now",
		]);
		// Too short for even that and a row of text: the compact label alone, never the text without its age.
		const short4 = screen({ ...base, entries: [{ id: "2", who: "otto", text: answer }] }, { columns: 60, rows: 4 });
		expect(short4.slice(2, -1)).toEqual(["otto [Not live; Snapshot as of 14:02 UTC (12 minutes ago)]"]);
		const narrow = screen({ ...base, entries: [{ id: "2", who: "otto", text: answer }] }, { columns: 40, rows: 5 });
		expect(narrow.slice(2, -1).join("")).not.toContain("right now");
		expect(narrow.slice(2, -1).join("").replaceAll("     ", "")).toContain("(12 minutes ago)");
		// A mixed reply in a short pane: the warning for the stale part and its age, not only what was read live.
		const mixed =
			"[Partly live: the factory's status was read live. The factory couldn't be reached for the rest, so it is from " +
			"Otto's Snapshot, not live (ticket geut/otto#9 as of 11:02 UTC (3 hours ago)).]\n" +
			Array.from({ length: 10 }, (_, i) => `line ${i}: all is well right now`).join("\n");
		for (const [rows, expected] of [
			[
				6,
				[
					"otto [Partly live; Snapshot as of 11:02 UTC (3 hours ago)]",
					"     line 8: all is well right now",
					"     line 9: all is well right now",
				],
			],
			[4, ["otto [Partly live; Snapshot as of 11:02 UTC (3 hours ago)]"]],
		] as const) {
			const drawn = screen({ ...base, answering: true, answer: mixed }, { columns: 60, rows });
			expect(drawn.slice(2, -1)).toEqual(expected);
		}
		// Several Snapshot parts keep each age; a part with no Snapshot is named too.
		const several =
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of " +
			"14:02 UTC (12 minutes ago); ticket geut/otto#9 as of 2026-12-15 11:02 UTC (2 days ago)). And there is no " +
			"Snapshot of ticket geut/otto#5 yet, so Otto doesn't know it.]\nx\ny\nz";
		const both = screen({ ...base, entries: [{ id: "2", who: "otto", text: several }] }, { columns: 200, rows: 5 });
		expect(both.slice(2, -1)).toEqual([
			"otto [Not live; Snapshot as of 14:02 UTC (12 minutes ago), 2026-12-15 11:02 UTC (2 days ago); some parts have no Snapshot]",
			"     z",
		]);
		// An answer that fits is drawn as it is, its label once.
		const short = `${label}\nall quiet`;
		const fits = screen({ ...base, entries: [{ id: "2", who: "otto", text: short }] }, { columns: 40, rows: 20 });
		expect(fits.filter((line) => line.includes("[Not live"))).toHaveLength(1);
		expect(fits.at(-2)).toBe("     all quiet");
		// A live answer, unlabelled, keeps its newest rows only, as before.
		const live = screen(
			{ ...base, entries: [{ id: "2", who: "otto", text: answer.slice(label.length + 1) }] },
			options,
		).slice(2, -1);
		expect(live[0]).not.toMatch(/Not live/);
		expect(live.at(-1)).toBe("     ticket 29 is in work right now");
	});

	it("keeps a judgment post's headline and Snapshot label in view with its text in a short pane", () => {
		const headline = '[Ticket geut/otto#9 an agent asks a question: "USD or tokens?".]';
		const label =
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (ticket geut/otto#9 as of 11:02 UTC (3 hours ago)).]";
		const post = `${headline}\n${label}\n${Array.from({ length: 20 }, (_, i) => `suggestion ${i}: answer it`).join("\n")}`;
		for (const input of [
			{ ...base, entries: [{ id: "1", who: "otto" as const, text: post }] },
			{ ...base, answering: true, answer: post },
		]) {
			// Room for the headline and the label whole, then the newest text.
			const roomy = screen(input, { columns: 200, rows: 7 }).slice(2, -1);
			expect(roomy).toEqual([
				`otto ${headline}`,
				`     ${label}`,
				"     suggestion 18: answer it",
				"     suggestion 19: answer it",
			]);
			// Too short for the label whole: the headline and the label compacted to its age, then the newest text.
			const short = screen(input, { columns: 80, rows: 6 }).slice(2, -1);
			expect(short).toEqual([
				`otto ${headline}`,
				"     [Not live; Snapshot as of 11:02 UTC (3 hours ago)]",
				"     suggestion 19: answer it",
			]);
			// Never any of the suggestion without the label.
			for (const rows of [4, 5, 6, 8, 10]) {
				const drawn = screen(input, { columns: 80, rows }).slice(2, -1).join("\n");
				if (drawn.includes("suggestion")) expect(drawn).toMatch(/Not live/);
			}
		}
	});

	it("keeps a newer reply in view below an older Snapshot answer it cuts", () => {
		const label =
			"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of " +
			"14:02 UTC (12 minutes ago); ticket geut/otto#9 as of 13:02 UTC (1 hour ago); ticket geut/otto#7 as of " +
			"12:02 UTC (2 hours ago)).]";
		const older = `${label}\n${Array.from({ length: 20 }, (_, i) => `old ${i} right now`).join("\n")}`;
		const entries = [
			{ id: "1", who: "otto" as const, text: older },
			{ id: "2", who: "owner" as const, text: "and now?" },
			{ id: "3", who: "otto" as const, text: "all live" },
		];
		// Three transcript rows: the compact label of the old answer takes at least three at 40 columns, so the old answer
		// is left out, and the newer question and answer show.
		const six = screen({ ...base, entries }, { columns: 40, rows: 6 }).slice(2, -1);
		expect(six).toEqual(["you  and now?", "otto all live"]);
		// Room for the old answer's compact label and a row of its text above the newer lines: all of them show.
		const wide = screen({ ...base, entries }, { columns: 200, rows: 7 }).slice(2, -1);
		expect(wide).toEqual([
			"otto [Not live; Snapshot as of 14:02 UTC (12 minutes ago), 13:02 UTC (1 hour ago), 12:02 UTC (2 hours ago)]",
			"     old 19 right now",
			"you  and now?",
			"otto all live",
		]);
		// Room for its whole label: that, then its newest text, then the newer lines.
		const tall = screen({ ...base, entries }, { columns: 400, rows: 8 }).slice(2, -1);
		expect(tall).toEqual([
			`otto ${label}`,
			"     old 18 right now",
			"     old 19 right now",
			"you  and now?",
			"otto all live",
		]);
		// Never a row of the old answer's text without its age.
		for (const drawn of [six, wide, tall]) {
			if (drawn.some((row) => row.includes("old "))) expect(drawn[0]).toMatch(/12 minutes ago/);
		}
	});

	it("shows Conversation text literally, so it can't move the cursor, erase or restyle the screen", () => {
		const hostile = "a\x1b[2J\x1b[Hb\x1b]0;title\x07c\rd\x9b31me\x7f";
		const lines = screen(
			{
				...base,
				entries: [{ id: "1", who: "owner", text: hostile }],
				answering: true,
				answer: "streaming \x1b[1A\x1b[Kpartial\tx",
				note: "Not said: \x1b[31mred\nnext",
				input: "typed\x1b[D",
			},
			{ columns: 80, rows: 20 },
		);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: no control character may reach the terminal.
		for (const line of lines) expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		expect(lines).toEqual([
			"Otto · answering…",
			"",
			"you  a^[[2J^[[Hb^[]0;title^Gc",
			"     d\ufffd31me^?",
			"otto streaming ^[[1A^[[Kpartial    x",
			"Not said: ^[[31mred^Jnext",
			"> typed^[[D",
		]);
		// The renderer's own styling still applies around the text.
		const styled = screen(
			{ ...base, entries: [{ id: "1", who: "otto", text: "\x1b[0m" }] },
			{
				columns: 40,
				rows: 10,
				accent: (text) => `\x1b[1m${text}\x1b[22m`,
			},
		);
		expect(styled[0]).toBe("\x1b[1mOtto\x1b[22m");
		expect(styled[2]).toBe("otto ^[[0m");
	});

	it("says when Otto can't be reached and since when, instead of showing the last lines as live", () => {
		const entries = [{ id: "1", who: "owner" as const, text: "hi" }];
		const lines = screen(
			{
				...base,
				reach: { state: "down", since: 1_000 },
				entries,
				answering: true,
				answer: "half an ans",
				note: 'Not said: "again": Otto can\'t be reached',
			},
			{ columns: 80, rows: 20, time: (at) => `t${at}` },
		);
		expect(lines).toEqual([
			"Otto · Otto can't be reached since t1000; trying again…",
			"",
			"you  hi",
			'Not said: "again": Otto can\'t be reached',
			"> ",
		]);
		// Before the first dial answered.
		expect(screen({ ...base, reach: { state: "connecting", since: 0 } }, { columns: 40, rows: 10 })[0]).toBe(
			"Otto · reaching Otto…",
		);
	});

	it("keeps the whole outage message and its time on a narrow pane with a full transcript", () => {
		const entries = Array.from({ length: 30 }, (_, i) => ({ id: String(i), who: "otto" as const, text: `line ${i}` }));
		const rows = 12;
		const columns = 40;
		const lines = screen(
			{
				...base,
				reach: { state: "down", since: 0 },
				entries,
				note: `Not answered: "${"a long line ".repeat(5)}": Otto can't be reached`,
				input: "x".repeat(60),
			},
			{ columns, rows, time: () => "12:34:56" },
		);
		// Exactly the pane: nothing scrolls, and no row is wider than the pane (so none wraps on its own).
		expect(lines.length).toBe(rows);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(columns);
		// The header, wrapped, at the top: the outage and its time in full.
		const top = lines.slice(0, lines.indexOf("")).join("");
		expect(top).toBe("Otto · Otto can't be reached since 12:34:56; trying again…");
		// The newest lines of the transcript fill what is left.
		expect(lines).toContain("otto line 29");
		expect(lines.at(-1)).toBe(`> ${"x".repeat(38)}`);
	});

	it("keeps wide transcript, notice and prompt text within a narrow outage pane", () => {
		const columns = 17;
		const rows = 10;
		const wide = "界";
		const emoji = "👩🏽‍💻";
		const input = {
			...base,
			reach: { state: "down" as const, since: 0 },
			entries: [{ id: "wide", who: "owner" as const, text: wide.repeat(12) }],
			input: `a${emoji.repeat(9)}e\u0301`,
		};
		const options = { columns, rows, time: () => "12:34:56" };
		const lines = screen(input, options);
		const prompt = `> ${emoji.repeat(7)}e\u0301`;
		expect(lines.slice(0, 4).join("")).toBe("Otto · Otto can't be reached since 12:34:56; trying again…");
		expect(lines.slice(4)).toEqual(["", `you  ${wide.repeat(6)}`, `     ${wide.repeat(6)}`, prompt]);
		const withNote = screen({ ...input, note: wide.repeat(48) }, options);
		expect(withNote).toEqual([...lines.slice(0, 5), ...Array(3).fill(wide.repeat(8)), `${wide.repeat(8)}…`, prompt]);
	});

	it("bounds a failure notice taller than the pane, keeping the outage banner, its time and the prompt", () => {
		const entries = Array.from({ length: 30 }, (_, i) => ({ id: String(i), who: "otto" as const, text: `line ${i}` }));
		const rows = 12;
		const columns = 40;
		const failed = "y".repeat(500);
		const lines = screen(
			{
				...base,
				reach: { state: "down", since: 0 },
				entries,
				note: `Not said: "${failed}": Otto can't be reached`,
				input: "typing",
			},
			{ columns, rows, time: () => "12:34:56" },
		);
		expect(lines.length).toBe(rows);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(columns);
		const blank = lines.indexOf("");
		expect(lines.slice(0, blank).join("")).toBe("Otto · Otto can't be reached since 12:34:56; trying again…");
		expect(lines.at(-1)).toBe("> typing");
		// The notice fills the rows between, its start kept and its end cut.
		const notice = lines.slice(blank + 1, -1);
		expect(notice[0]?.startsWith('Not said: "yyyy')).toBe(true);
		expect(notice.at(-1)?.endsWith("…")).toBe(true);
		// A pane with no room for it at all still shows the banner and the prompt.
		const tiny = screen(
			{ ...base, reach: { state: "down", since: 0 }, note: failed, input: "" },
			{ columns, rows: 4, time: () => "12:34:56" },
		);
		expect(tiny).toHaveLength(4);
		expect(tiny.slice(0, 2).join("")).toMatch(/Otto can't be reached since 12:34:56/);
		expect(tiny.at(-1)).toBe("> ");
	});

	it("says when it is still connecting", () => {
		expect(screen({ ...base, live: false }, { columns: 40, rows: 10 })[0]).toBe("Otto · connecting…");
	});

	const asked = (id: string, topic: string) => ({
		id,
		who: "otto" as const,
		text: [
			`[Needs you ${id}: "What to do about ${topic}?"]`,
			`1. "Merge ${topic}"`,
			`2. "Wait on ${topic}"`,
			`Otto's reasoning: "I lean to waiting on ${topic}: its tests are flaky."`,
			`Answer with /answer ${id} <option number or your own words>.`,
		].join("\n"),
	});
	const open = (id: string, topic: string) => ({
		id,
		decision: `What to do about ${topic}?`,
		options: [`Merge ${topic}`, `Wait on ${topic}`],
		reasoning: `I lean to waiting on ${topic}: its tests are flaky.`,
	});
	const TITLE = "/show [id] · /answer <id> <n>";

	it("shows the open Needs you items under the header, and none once answered", () => {
		const entries = [{ id: "0", who: "owner" as const, text: "unsure PR 7" }, asked("1a2b3c4d", "PR 7")];
		const lines = screen({ ...base, entries, needsYou: [open("1a2b3c4d", "PR 7")] }, { columns: 80, rows: 20 });
		expect(lines).toEqual([
			"Otto",
			"",
			`Needs you · 1 open · ${TITLE}`,
			'  1a2b3c4d "What to do about PR 7?"',
			"you  unsure PR 7",
			'otto [Needs you 1a2b3c4d: "What to do about PR 7?"]',
			'     1. "Merge PR 7"',
			'     2. "Wait on PR 7"',
			`     Otto's reasoning: "I lean to waiting on PR 7: its tests are flaky."`,
			"     Answer with /answer 1a2b3c4d <option number or your own words>.",
			"> ",
		]);
		// Answered: the section goes, the line stays in the Conversation.
		expect(screen({ ...base, entries }, { columns: 80, rows: 20 })).toEqual([...lines.slice(0, 2), ...lines.slice(4)]);
	});

	it("keeps the open items in view as the Conversation scrolls, on a narrow short pane", () => {
		const entries = Array.from({ length: 40 }, (_, i) => ({ id: String(i), who: "otto" as const, text: `line ${i}` }));
		const ids = ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3", "aaaaaaa4", "aaaaaaa5"];
		const needsYou = ids.map((id) => open(id, `the very long ticket ${id}`));
		const columns = 24;
		const rows = 12;
		const lines = screen({ ...base, entries, needsYou, input: "typing" }, { columns, rows });
		expect(lines).toHaveLength(rows);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(columns);
		expect(lines.slice(0, 6)).toEqual([
			"Otto",
			"",
			"Needs you · 5 open · /s…",
			'  aaaaaaa1 "What to do …',
			'  aaaaaaa2 "What to do …',
			"  +3 more (/show)",
		]);
		// The newest lines fill what is left, the prompt last.
		expect(lines.slice(6)).toEqual([
			"otto line 35",
			"otto line 36",
			"otto line 37",
			"otto line 38",
			"otto line 39",
			"> typing",
		]);
		// Not live while Otto can't be reached: the last known items, marked, under the outage header.
		const down = screen(
			{ ...base, reach: { state: "down", since: 0 }, entries, needsYou: needsYou.slice(0, 1) },
			{ columns: 80, rows, time: () => "12:34:56" },
		);
		expect(down.slice(0, 4)).toEqual([
			"Otto · Otto can't be reached since 12:34:56; trying again…",
			"",
			`Needs you · 1 open (not live) · ${TITLE}`,
			'  aaaaaaa1 "What to do about the very long ticket aaaaaaa1?"',
		]);
		expect(down.at(-1)).toBe("> ");
		// A pane with no room to spare still shows the header and the prompt.
		const tiny = screen({ ...base, entries, needsYou }, { columns, rows: 3 });
		expect(tiny).toEqual(["Otto", "", "> "]);
	});

	it("compacts the open items in a short pane, so Otto carrying on after an answer stays in view", () => {
		const ids = ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3", "aaaaaaa4"];
		const entries = [
			{ id: "1", who: "owner" as const, text: "/answer aaaaaaa1 2" },
			{
				id: "1:reply",
				who: "otto" as const,
				text: "Answered Needs you aaaaaaa1 with option 2. Otto carries on with it.",
			},
			{ id: "2", who: "otto" as const, text: "Carrying on with Needs you aaaaaaa1" },
		];
		// One of four answered: three still open, in an 80×7 pane.
		const needsYou = ids.slice(1).map((id) => open(id, `PR ${id}`));
		const lines = screen({ ...base, entries, needsYou }, { columns: 80, rows: 7 });
		expect(lines).toEqual([
			"Otto",
			"",
			`Needs you · 3 open · ${TITLE}`,
			"  +3 more (/show)",
			"otto Answered Needs you aaaaaaa1 with option 2. Otto carries on with it.",
			"otto Carrying on with Needs you aaaaaaa1",
			"> ",
		]);
		// Taller, the items show, and the Conversation keeps at least half the rows between the header and the prompt.
		const taller = screen({ ...base, entries, needsYou }, { columns: 80, rows: 12 });
		expect(taller.slice(2, 7)).toEqual([
			`Needs you · 3 open · ${TITLE}`,
			'  aaaaaaa2 "What to do about PR aaaaaaa2?"',
			'  aaaaaaa3 "What to do about PR aaaaaaa3?"',
			'  aaaaaaa4 "What to do about PR aaaaaaa4?"',
			"you  /answer aaaaaaa1 2",
		]);
		expect(taller.slice(-3)).toEqual([
			"otto Answered Needs you aaaaaaa1 with option 2. Otto carries on with it.",
			"otto Carrying on with Needs you aaaaaaa1",
			"> ",
		]);
	});

	it("shows every open item in full with `/show`, a page at a time, wherever its line is in the Conversation", () => {
		const entries = Array.from({ length: 40 }, (_, i) => ({ id: String(i), who: "otto" as const, text: `line ${i}` }));
		const needsYou = ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3"].map((id) => open(id, `PR ${id}`));
		const full = (id: string) => [
			`otto [Needs you ${id}: "What to do about PR ${id}?"]`,
			`     1. "Merge PR ${id}"`,
			`     2. "Wait on PR ${id}"`,
			`     Otto's reasoning: "I lean to waiting on PR ${id}: its tests are flaky."`,
			`     Answer with /answer ${id} <option number or your own words>.`,
		];
		const options = { columns: 80, rows: 24 };
		const shown = (show: { id?: string; page: number }) =>
			screen({ ...base, entries, needsYou, show }, options).slice(6, -1);
		// All of them, over pages of the Conversation's rows (17 here, less the row saying where it is).
		const all = [...full("aaaaaaa1"), "", ...full("aaaaaaa2"), "", ...full("aaaaaaa3")];
		expect(shown({ page: 0 })).toEqual([...all.slice(0, 16), "Page 1 of 2 · Enter for more"]);
		expect(shown({ page: 1 })).toEqual([...all.slice(16), "Page 2 of 2 · Enter goes back"]);
		// Past the last page, the Conversation again.
		expect(shown({ page: 2 }).at(-1)).toBe("otto line 39");
		// One by its ID; an ID no longer open says so.
		expect(shown({ id: "aaaaaaa2", page: 0 })).toEqual([...full("aaaaaaa2"), "Enter goes back"]);
		expect(shown({ id: "gone", page: 0 })).toEqual(["Needs you gone isn't open.", "Enter goes back"]);
	});

	it("opens `/show` from the prompt, turns its pages with Enter, and leaves it when a line is said", () => {
		const said: string[] = [];
		const prompt = createPrompt(
			async (text) => void said.push(text),
			() => {},
			() => {},
		);
		prompt.onInput("/show\r");
		expect(prompt.state.show).toEqual({ page: 0 });
		prompt.onInput("\r");
		expect(prompt.state.show).toEqual({ page: 1 });
		prompt.onInput("/show 1a2b3c4d\r");
		expect(prompt.state.show).toEqual({ id: "1a2b3c4d", page: 0 });
		prompt.onInput("/answer 1a2b3c4d 2\r");
		expect(prompt.state.show).toBeUndefined();
		expect(said).toEqual(["/answer 1a2b3c4d 2"]);
	});

	it("opens the reply to the `/audit` line just said, not an earlier one's, unless something else was said since", () => {
		const prompt = createPrompt(
			async () => {},
			() => {},
			() => {},
		);
		const pair = (id: string, reply: string) => [
			{ id, who: "owner" as const, text: "/audit" },
			{ id: `${id}:reply`, who: "otto" as const, text: reply },
		];
		const old = pair("1", "old");
		prompt.onEntries(old);
		prompt.onInput("/audit\r");
		prompt.onEntries(old);
		expect(prompt.state.show).toBeUndefined();
		prompt.onEntries([...old, ...pair("2", "new")]);
		expect(prompt.state.show).toEqual({ reply: "new", page: 0 });
		prompt.onInput("/audit\r");
		expect(prompt.state.show).toBeUndefined();
		prompt.onInput("hello\r");
		prompt.onEntries([...old, ...pair("2", "new"), ...pair("3", "newer")]);
		expect(prompt.state.show).toBeUndefined();
	});

	it("never shows a page of a /factory reply without how fresh it is, however short the pane", () => {
		const label =
			"[Not live: no factory bridge is linked. This is Otto's last view of the factory, as of 09:58 UTC (2 minutes ago).]";
		const reply = `${label}\n${Array.from({ length: 9 }, (_, i) => `- ticket ${i}`).join("\n")}`;
		const entries = [{ id: "1", who: "otto" as const, text: reply }];
		for (let rows = 4; rows <= 12; rows += 1) {
			for (let page = 0; page < 10; page += 1) {
				const lines = screen({ ...base, entries, show: { reply, page } }, { columns: 60, rows });
				expect(lines.length).toBeLessThanOrEqual(rows);
				if (lines.some((line) => line.includes("- ticket"))) expect(lines[2]).toContain("[Not live");
			}
		}
	});

	it("keeps a Needs you's headline in view when its line is cut at the top", () => {
		const entries = [asked("1a2b3c4d", "PR 7")];
		const lines = screen({ ...base, entries }, { columns: 80, rows: 6 });
		expect(lines).toEqual([
			"Otto",
			"",
			'otto [Needs you 1a2b3c4d: "What to do about PR 7?"]',
			`     Otto's reasoning: "I lean to waiting on PR 7: its tests are flaky."`,
			"     Answer with /answer 1a2b3c4d <option number or your own words>.",
			"> ",
		]);
	});
});
