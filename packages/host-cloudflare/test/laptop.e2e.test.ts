// End to end for the laptop tools: a real workerd under `wrangler dev` hosts Otto (scripted model), and the real
// `otto link`, started in a temp project, runs this machine's own pi-env daemon there. A Chord client says the owner's
// lines and reads Otto's answers.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { screen } from "../../factory-bridge/src/tui/screen.ts";
import { type BridgePrincipal, OttoView } from "../../factory-bridge/src/tui/v1.ts";
import { FACTORY_TOKEN, type FakeFactory, startFakeFactory } from "../../factory-bridge/test/fake-factory.ts";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, sleep, start, wranglerBin } from "./processes.ts";

describe("Otto's laptop tools, through the bridge", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let project: string;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let proxy: LinkProxy;
	let bridge: ReturnType<typeof start>;
	let client: Host<OttoPrincipal>;
	let conversation: Reference<typeof Conversation>;
	let browser: Browser | undefined;

	const temp = (prefix: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	};
	/** The owner says a line; Otto's answer to it. */
	const ask = async (text: string, timeoutMs = 30_000) => {
		const answers = () => conversation.entries.value.filter((line) => line.who === "otto");
		const before = answers().length;
		await conversation.say({ text }, BACKGROUND_CONTEXT);
		const deadline = Date.now() + timeoutMs;
		while (answers().length === before) {
			if (Date.now() > deadline) throw new Error(`no answer to ${text}`);
			await sleep(100);
		}
		return answers().at(-1)?.text ?? "";
	};
	const startBridge = async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: project });
		children.push(bridge);
		await bridge.until("linked to Otto");
	};
	const stopBridge = async () => {
		const exited = new Promise((resolve) => bridge.child.once("exit", resolve));
		bridge.kill("SIGINT");
		await exited;
	};

	beforeAll(async () => {
		port = await freePort();
		project = temp("otto-project-");
		writeFileSync(join(project, "notes.md"), "the plan is blue\n");
		factory = await startFakeFactory();
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = {
			OTTO_HOME: temp("otto-"),
			OTTO_URL: proxy.url,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
			OTTO_ACCESS_CLIENT_ID: "client-id-for-laptop-e2e",
			OTTO_ACCESS_CLIENT_SECRET: "client-secret-for-laptop-e2e",
		};
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", temp("otto-e2e-state-"));
		const host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		await startBridge();
		client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
	});

	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);

	afterAll(async () => {
		await browser?.close();
		conversation?.release();
		await client?.close(BACKGROUND_CONTEXT).catch(() => {});
		for (const child of children) child.kill();
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("reads and lists the project's files", async () => {
		expect(await ask("read notes.md")).toContain("the plan is blue");
		expect(await ask("list .")).toContain("notes.md");
	});

	it("writes a new file and edits an existing one on disk", async () => {
		await ask("write made.txt: by Otto");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("by Otto");
		await ask("edit notes.md: blue => green");
		expect(readFileSync(join(project, "notes.md"), "utf8")).toBe("the plan is green\n");
	});

	it("refuses to write the factory's state database", async () => {
		const db = join(project, ".factory/db/state.sqlite");
		mkdirSync(join(project, ".factory/db"), { recursive: true });
		writeFileSync(db, "state");
		await ask("write .factory/db/state.sqlite: gone");
		await ask("bash echo gone > .factory/db/state.sqlite");
		const said = () => conversation.entries.value.map((entry) => entry.text).join("\n");
		await vi.waitFor(() => {
			expect(said()).toContain("write was refused by a hard limit");
			expect(said()).toContain("bash was refused by a hard limit");
		}, 15_000);
		expect(readFileSync(db, "utf8")).toBe("state");
	});

	it("keeps the last Second opinion in /debug, however many calls a hard limit refuses after it", async () => {
		const debug = async () => (await fetch(`http://127.0.0.1:${port}/debug`)).json();
		await ask("write judged.txt: by Otto");
		const before = await debug();
		expect(before.lastVerdict).toMatchObject({ kind: "agreed" });
		const newest = async () => Number(/^a(\d+): /m.exec(await ask("/audit"))?.[1]);
		const judged = await newest();
		expect(await ask("break the hard limit over and over")).toContain("write was refused by a hard limit");
		expect((await newest()) - judged).toBeGreaterThan(50);
		expect(await debug()).toMatchObject({ secondOpinions: before.secondOpinions, lastVerdict: before.lastVerdict });
	});

	it("runs a quick command in the project, without the bridge's secrets", async () => {
		const answer = await ask('bash pwd; echo "[$OTTO_FACTORY_TOKEN][$OTTO_ACCESS_CLIENT_SECRET]"; exit 3');
		expect(answer).toContain(project);
		expect(answer).toContain("[][]");
		expect(answer).toMatch(/code 3/);
	});

	it("gives a successful command's output and its exit code 0", async () => {
		const answer = await ask("bash echo all good");
		expect(answer).toContain("all good");
		expect(answer).toContain("Command exited with code 0");
	});

	it("masks the bridge's secrets in a file, a file's name and a command's output", async () => {
		const access = env.OTTO_ACCESS_CLIENT_SECRET ?? "";
		const stars = (secret: string) => "*".repeat(secret.length);
		writeFileSync(join(project, "secrets.env"), `first=1\nTOKEN=${FACTORY_TOKEN}\nACCESS=${access}\nlast=2\n`);
		writeFileSync(join(project, `${FACTORY_TOKEN}.txt`), "");
		const answers = [await ask("read secrets.env"), await ask("bash cat secrets.env")];
		for (const answer of answers) {
			expect(answer).toContain("first=1");
			expect(answer).toContain(`TOKEN=${stars(FACTORY_TOKEN)}`);
			expect(answer).toContain(`ACCESS=${stars(access)}`);
			expect(answer).toContain("last=2");
		}
		answers.push(await ask("list ."));
		expect(answers[2]).toContain(`${stars(FACTORY_TOKEN)}.txt`);
		expect(answers.join("\n")).not.toContain(FACTORY_TOKEN);
		expect(answers.join("\n")).not.toContain(access);
	});

	it("shows a running command's output growing in the TUI and on the phone, as literal text, until it ends", async () => {
		// `--serve` is `otto tui` without Chord's launcher, which needs Node 26; its screen is drawn here from its view.
		const tui = start({ name: "otto tui --serve", args: [cli, "tui", "--serve"], env, cwd: project });
		children.push(tui);
		await tui.until("serving the TUI at");
		const [, url = "", tokenFile = ""] = /serving the TUI at (\S+) \(owner token: (\S+)\)/.exec(tui.output()) ?? [];
		const tuiClient = createHost<BridgePrincipal>({ onError: () => {} });
		await tuiClient.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`${url.replace(/^http/, "ws")}/chord`, {
			headers: { authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}` },
		} as unknown as string[]);
		tuiClient.connect(webSocketLink(socket as never), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
		const view = await tuiClient.get(OttoView, {}, BACKGROUND_CONTEXT);
		try {
			browser = await chromium.launch();
			const page = await browser.newPage({ viewport: { width: 360, height: 640 } });
			await page.goto(`http://127.0.0.1:${port}/`);
			await page.waitForFunction(() => document.body.dataset.reach === "up");

			const drawn = () =>
				screen(
					{
						live: true,
						reach: view.reach.value,
						entries: view.entries.value,
						answering: view.answering.value,
						answer: view.answer.value,
						needsYou: view.needsYou.value,
						runningTools: view.runningTools.value,
						input: "",
						note: "",
					},
					{ columns: 80, rows: 24 },
				);
			/** The rows of the running tool's output in the TUI, and its text on the phone. */
			const desk = () => {
				const rows = drawn();
				const at = rows.indexOf("     running bash");
				return at < 0
					? ""
					: rows
							.slice(at + 1, -1)
							.map((row) => row.trim())
							.join("\n");
			};
			const phone = async () => (await page.locator("#tools .output").allTextContents()).join("").trimEnd();
			const deskSeen = new Set<string>();
			const phoneSeen = new Set<string>();
			const done = join(project, "stream-done");
			const command = `printf '\\033[2J\\177<b id=injected>1</b>\\n'; sleep 1; echo 2; sleep 1; echo 3; sleep 1; touch stream-done`;
			const answer = ask(`bash ${command}`);
			const deadline = Date.now() + 30_000;
			while (!existsSync(done) && Date.now() < deadline) {
				const [atDesk, onPhone] = [desk(), await phone()];
				// Seen before the command ended.
				if (existsSync(done)) break;
				if (atDesk) deskSeen.add(atDesk);
				if (onPhone) phoneSeen.add(onPhone);
				expect(await page.locator("#injected").count()).toBe(0);
				expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
				await sleep(50);
			}
			const first = "^[[2J^?<b id=injected>1</b>";
			const growing = [first, `${first}\n2`, `${first}\n2\n3`];
			expect([...deskSeen]).toEqual(growing);
			expect([...phoneSeen]).toEqual(growing);

			// The call ended: the output leaves both, and the answer shows as before.
			expect(await answer).toContain("Command exited with code 0");
			await page.locator("#log .line.otto", { hasText: "Command exited with code 0" }).last().waitFor();
			await page.waitForFunction(() => document.getElementById("tools")?.childElementCount === 0);
			const until = Date.now() + 10_000;
			while (view.answering.value || view.runningTools.value.length > 0) {
				if (Date.now() > until) throw new Error("the TUI still shows a running tool");
				await sleep(50);
			}
			expect(drawn().join("\n")).not.toContain("running bash");
		} finally {
			view.release();
			await tuiClient.close(BACKGROUND_CONTEXT);
			const exited = new Promise((resolve) => tui.child.once("exit", resolve));
			tui.kill("SIGINT");
			await exited;
		}
	});

	it("refuses a bash call over 60 s, and stops a command at its timeout", async () => {
		expect(await ask("bash for 61 s: touch ran")).toContain("laptop_run");
		expect(await ask("bash for 1 s: sleep 3; touch ran")).toMatch(/timed out/);
		await sleep(3_000);
		expect(existsSync(join(project, "ran"))).toBe(false);
	});

	it("fails at once with no bridge linked, and works again once one is", async () => {
		await stopBridge();
		expect(await ask("read notes.md", 10_000)).toContain("No factory bridge is connected");
		await startBridge();
		expect(await ask("read notes.md")).toContain("the plan is green");
	});
});
