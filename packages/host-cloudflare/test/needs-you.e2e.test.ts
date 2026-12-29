// End to end for Needs you: a real workerd under `wrangler dev` hosts Otto (scripted model: "unsure <topic>" makes it
// call `ask_owner`), the real `otto link` dials it, and `otto say "/needs"` and `otto say "/answer <id> …"` list and
// answer the open items. While one is open the object hibernates, and it outlives workerd being killed and restarted;
// the answer resumes the work in the Conversation, once, also when the same say is sent again.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { PROTOCOL_VERSION } from "@otto/core/protocol";
import { type BridgePrincipal, OttoView } from "@otto/factory-bridge/v1";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { screen } from "../../factory-bridge/src/tui/screen.ts";
import { cli, config, freePort, idleAlarm, root, sleep, start, wranglerBin } from "./processes.ts";

/** The Needs you ID in Otto's reply to "unsure …" or `/answer`. */
const idIn = (reply: string) => {
	const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1];
	if (id === undefined) throw new Error(`no Needs you in ${JSON.stringify(reply)}`);
	return id;
};

/** What `/needs` lists for the scripted model's Needs you about `topic`. */
const listed = (id: string, topic: string) =>
	`${id}: "What to do about ${topic}?"\n  1. "Merge ${topic}"\n  2. "Wait on ${topic}"`;

/** Otto's line once it carries on with an answer (the scripted model's resume). */
const carryingOn = (id: string, answer: string) => `otto: Carrying on with Needs you ${id}: ${answer}`;

describe("Needs you, through `otto say`, in the real object", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let env: Record<string, string>;
	let host: ReturnType<typeof start>;
	let bridge: ReturnType<typeof start>;
	/** The Needs you open across the hibernation and the restart. */
	let first: string;

	const startHost = async () => {
		host = start({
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
				state,
				"--show-interactive-dev-session=false",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};
	const stopHost = async () => {
		const exited = new Promise((resolve) => host.child.once("exit", resolve));
		host.kill();
		await exited;
	};
	const otto = async (...args: string[]) =>
		(await promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }))
			.stdout;
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as {
			instance: string;
			alarm: number | null;
			bridges: number;
			chords: number;
		};
	const debugCalls = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { instance: string; modelCalls: number };
	/** The Conversation's lines over a Chord link, as the TUI holds them, once `check` passes; the link is closed after. */
	const conversationUntil = async (check: (lines: string[]) => boolean, timeoutMs = 20_000) => {
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		client.connect(
			webSocketLink(new WebSocket(`ws://127.0.0.1:${port}/chord`) as never),
			{ principal: { kind: "otto" } },
			BACKGROUND_CONTEXT,
		);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		try {
			const lines = () => conversation.entries.value.map((line) => `${line.who}: ${line.text}`);
			const deadline = Date.now() + timeoutMs;
			while (!check(lines())) {
				if (Date.now() > deadline) throw new Error(`timed out; the Conversation:\n${lines().join("\n")}`);
				await sleep(50);
			}
			return lines();
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	};

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		env = { OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		await startHost();
		bridge = start({ name: "otto link", args: [cli, "link"], env });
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

	afterAll(() => {
		for (const child of children) child.kill();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("lists none, then the Needs you Otto asks, while Otto still answers other lines", async () => {
		expect(await otto("say", "/needs")).toBe("No Needs you is open.\n");
		const asked = await otto("say", "unsure PR 7");
		expect(asked).toMatch(/^ask_owner answered: Asked the owner: Needs you [0-9a-f]{8} /);
		first = idIn(asked);
		expect(await otto("say", "hi")).toBe('heard "hi" (line 2)\n');
		expect(await otto("say", "/needs")).toBe(
			`1 Needs you is open:\n${listed(first, "PR 7")}\nAnswer one with /answer <id> <option number or your own words>.\n`,
		);
	});

	it("hibernates with a Needs you open and nothing else running", async () => {
		const before = await debug();
		// The idle alarm: the budget's next 00:00 UTC. Waiting on the owner arms nothing.
		expect(before).toMatchObject({ bridges: 1, chords: 0, alarm: idleAlarm() });
		await sleep(20_000);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		expect(await otto("say", "/needs")).toContain(listed(first, "PR 7"));
	});

	it("keeps it open when workerd is killed and restarted, and the answer by option number resumes the work", async () => {
		await stopHost();
		await startHost();
		await bridge.until("linked to Otto");
		expect(await otto("say", "/needs")).toContain(listed(first, "PR 7"));

		expect(await otto("say", `/answer ${first} 2`)).toBe(
			`Answered Needs you ${first} with option 2, "Wait on PR 7". Otto carries on with it.\n`,
		);
		const lines = await conversationUntil((seen) => seen.includes(carryingOn(first, 'option 2, "Wait on PR 7"')));
		expect(lines.slice(-3)).toEqual([
			`owner: /answer ${first} 2`,
			`otto: Answered Needs you ${first} with option 2, "Wait on PR 7". Otto carries on with it.`,
			carryingOn(first, 'option 2, "Wait on PR 7"'),
		]);
		expect(await otto("say", "/needs")).toBe("No Needs you is open.\n");
		expect(await otto("say", `/answer ${first} 1`)).toBe(
			`Needs you ${first} was already answered: this answer changes nothing.\n`,
		);
	});

	it("records the owner's own words, and Otto carries on with them", async () => {
		const id = idIn(await otto("say", "unsure PR 8"));
		expect(await otto("say", `/answer ${id} ask Ana first`)).toBe(
			`Answered Needs you ${id} in your own words, "ask Ana first". Otto carries on with it.\n`,
		);
		await conversationUntil((seen) => seen.includes(carryingOn(id, '"ask Ana first"')));
	});

	it("dismisses one with `/dismiss`, for good: nothing resumes, also after workerd restarts", async () => {
		const id = idIn(await otto("say", "unsure PR 12"));
		const { modelCalls } = await debugCalls();
		const dismissed = `Dismissed Needs you ${id}. Nothing was answered or run.`;
		expect(await otto("say", `/dismiss ${id} ${first} nope`)).toBe(
			[
				dismissed,
				`Needs you ${first} was already answered, with option 2, "Wait on PR 7": it wasn't dismissed, and the answer stands.`,
				'No Needs you "nope". /needs lists the open ones.\n',
			].join("\n"),
		);
		expect(await otto("say", "/needs")).toBe("No Needs you is open.\n");
		await sleep(1_000);
		expect((await debugCalls()).modelCalls).toBe(modelCalls);

		await stopHost();
		await startHost();
		await bridge.until("linked to Otto");
		const restarted = (await debugCalls()).modelCalls;
		expect(await otto("say", `/answer ${id} 1`)).toBe(`Needs you ${id} was dismissed: this answer changes nothing.\n`);
		expect(await otto("say", `/dismiss ${id}`)).toBe(`Needs you ${id} was already dismissed: nothing changed.\n`);
		await sleep(1_000);
		expect((await debugCalls()).modelCalls).toBe(restarted);
		const lines = await conversationUntil((seen) => seen.includes(`owner: /dismiss ${id}`));
		expect(lines.some((line) => line.startsWith(`otto: [Needs you ${id}: `))).toBe(true);
		expect(lines.some((line) => line.startsWith(`otto: Carrying on with Needs you ${id}`))).toBe(false);

		// The same question again raises nothing.
		expect(await otto("say", "unsure PR 12")).toContain(`dismissed this without answering it, as Needs you ${id}`);
		expect(await otto("say", "/needs")).toBe("No Needs you is open.\n");
	});

	it("shows a Needs you and the open items in `otto tui`, and answering there resumes the work", async () => {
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
		const waitFor = async <T>(read: () => T, check: (value: T) => boolean) => {
			const deadline = Date.now() + 20_000;
			while (!check(read())) {
				if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(read())}`);
				await sleep(50);
			}
			return read();
		};
		const lines = () => view.entries.value.map((line) => `${line.who}: ${line.text}`);
		try {
			await waitFor(
				() => view.reach.value.state,
				(state) => state === "up",
			);
			await view.say({ text: "unsure PR 10", waitForAnswer: true }, BACKGROUND_CONTEXT);
			const open = await waitFor(
				() => view.needsYou.value,
				(items) => items.some((item) => item.decision === "What to do about PR 10?"),
			);
			const item = open.find((it) => it.decision === "What to do about PR 10?");
			const id = item?.id ?? "";
			expect(item).toEqual({
				id,
				decision: "What to do about PR 10?",
				options: ["Merge PR 10", "Wait on PR 10"],
				reasoning: "I lean to waiting on PR 10: its tests are flaky.",
			});
			const asked = [
				`otto: [Needs you ${id}: "What to do about PR 10?"]`,
				'1. "Merge PR 10"',
				'2. "Wait on PR 10"',
				`Otto's reasoning: "I lean to waiting on PR 10: its tests are flaky."`,
				`Answer with /answer ${id} <option number or your own words>.`,
			].join("\n");
			await waitFor(lines, (seen) => seen.includes(asked));
			// What the TUI draws from that view: the open item under the header, the Needs you in the Conversation.
			const drawn = screen(
				{
					live: true,
					reach: view.reach.value,
					entries: view.entries.value,
					answering: false,
					answer: "",
					needsYou: view.needsYou.value,
					input: "",
				},
				{ columns: 80, rows: 24 },
			);
			expect(drawn[2]).toMatch(/^Needs you · \d+ open · \/show \[id\] · \/answer <id> <n>$/);
			expect(drawn).toContain(`  ${id} "What to do about PR 10?"`);
			expect(drawn).toContain(`otto [Needs you ${id}: "What to do about PR 10?"]`);

			await view.say({ text: `/answer ${id} 1`, waitForAnswer: true }, BACKGROUND_CONTEXT);
			await waitFor(lines, (seen) => seen.includes(carryingOn(id, 'option 1, "Merge PR 10"')));
			await waitFor(
				() => view.needsYou.value.map((it) => it.id),
				(ids) => !ids.includes(id),
			);
			expect(lines()).toContain(asked);
		} finally {
			view.release();
			await client.close(BACKGROUND_CONTEXT);
		}
		const exited = new Promise<number | null>((resolve) => tui.child.once("exit", (code) => resolve(code)));
		tui.kill("SIGINT");
		expect(await exited).toBe(0);
	});

	it("gives the same reply to the same `/answer` say sent again, and resumes the work once", async () => {
		// The test plays the bridge to send one say twice under its sayId: `otto link` would take the socket back.
		bridge.kill();
		const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
		const messages: Array<{ type: string; sayId?: string; text?: string }> = [];
		ws.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		const answerTo = async (sayId: string, text: string) => {
			const seen = messages.length;
			ws.send(JSON.stringify({ type: "say", sayId, text }));
			const deadline = Date.now() + 10_000;
			for (;;) {
				const answer = messages.slice(seen).find((message) => message.sayId === sayId);
				if (answer !== undefined) return answer;
				if (Date.now() > deadline) throw new Error(`no answer to ${sayId}: ${JSON.stringify(messages)}`);
				await sleep(50);
			}
		};
		try {
			ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION }));
			const id = idIn((await answerTo("ask-9", "unsure PR 9")).text ?? "");
			const answered = await answerTo("answer-9", `/answer ${id} 1`);
			expect(answered).toEqual({
				type: "answer",
				sayId: "answer-9",
				text: `Answered Needs you ${id} with option 1, "Merge PR 9". Otto carries on with it.`,
			});
			await conversationUntil((seen) => seen.includes(carryingOn(id, 'option 1, "Merge PR 9"')));
			const { modelCalls } = await debugCalls();
			expect(await answerTo("answer-9", `/answer ${id} 1`)).toEqual(answered);
			await sleep(1_000);
			expect((await debugCalls()).modelCalls).toBe(modelCalls);
			// Once the Chord link has the Conversation up to the resume.
			const lines = await conversationUntil((seen) => seen.includes(carryingOn(id, 'option 1, "Merge PR 9"')));
			expect(lines.filter((line) => line === `owner: /answer ${id} 1`)).toHaveLength(1);
			expect(lines.filter((line) => line.startsWith(`otto: Carrying on with Needs you ${id}`))).toHaveLength(1);

			// A plain reply is the same: its say sent again gets the same acknowledgment, and runs nothing.
			const plain = idIn((await answerTo("ask-11", "unsure PR 11")).text ?? "");
			const replied = await answerTo("reply-11", "Wait on PR 11.");
			expect(replied.text).toBe(`Answered Needs you ${plain} with option 2, "Wait on PR 11". Otto carries on with it.`);
			await conversationUntil((seen) => seen.includes(carryingOn(plain, 'option 2, "Wait on PR 11"')));
			const calls = (await debugCalls()).modelCalls;
			expect(await answerTo("reply-11", "Wait on PR 11.")).toEqual(replied);
			await sleep(1_000);
			expect((await debugCalls()).modelCalls).toBe(calls);
		} finally {
			ws.close();
		}
	});
});
