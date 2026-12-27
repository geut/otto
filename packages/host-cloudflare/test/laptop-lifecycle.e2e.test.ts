// End to end for the laptop connection's lifecycle: a real workerd under `wrangler dev` hosts Otto (scripted model), and
// the real `otto link` runs in a temp project behind a proxy that can drop the link. Lines go through `otto say`, not a
// Chord client: an open Chord link keeps the object awake.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, idleAlarm, root, sleep, start, wranglerBin } from "./processes.ts";

type Debug = { instance: string; bridges: number; alarm: number | null };

describe("the laptop connection's lifecycle", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let project: string;
	let env: Record<string, string>;
	let proxy: LinkProxy;
	let bridge: ReturnType<typeof start>;

	const temp = (prefix: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(dir);
		return dir;
	};
	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	const holdLaptop = async (hold: boolean) => {
		expect((await fetch(`http://127.0.0.1:${port}/debug/hold-laptop?hold=${hold}`)).status).toBe(204);
	};
	/** `otto say`: Otto's answer. It waits through a drop. */
	const say = async (text: string) =>
		(
			await promisify(execFile)(process.execPath, [cli, "say", text], {
				cwd: root,
				env: { ...process.env, ...env },
			})
		).stdout;
	const startBridge = async () => {
		bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: project });
		children.push(bridge);
		await bridge.until("linked to Otto");
	};
	const linkedTimes = () => bridge.output().split("linked to Otto at").length - 1;
	const until = async (check: () => boolean, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!check()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await sleep(50);
		}
	};
	const inProject = (name: string) => existsSync(join(project, name));
	/** Every daemon seen under a bridge: one that outlives its bridge gets another parent, and still counts. */
	const seen = new Set<number>();
	/** How many daemons run now. */
	const daemons = () => {
		const processes = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
			.split("\n")
			.flatMap((line) => {
				const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
				return match?.[3]?.includes("pi-env") ? [{ pid: Number(match[1]), parent: Number(match[2]) }] : [];
			});
		for (const { pid, parent } of processes) if (parent === bridge.child.pid) seen.add(pid);
		return processes.filter(({ pid }) => seen.has(pid)).length;
	};

	beforeAll(async () => {
		port = await freePort();
		project = temp("otto-project-");
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = { OTTO_HOME: temp("otto-"), OTTO_URL: proxy.url };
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
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("starts the daemon on the first call, ends it once Otto is idle, and then the object hibernates", async () => {
		expect(await say("hello")).toContain("hello");
		expect(daemons()).toBe(0);
		expect(await say("bash echo first")).toContain("first");
		expect(daemons()).toBe(1);
		await until(() => daemons() === 0, 10_000);

		const before = await debug();
		expect(before).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		await sleep(20_000);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after).toMatchObject({ bridges: 1, alarm: idleAlarm() });
		expect(await say("bash echo second")).toContain("second");
		await until(() => daemons() === 0, 10_000);
	});

	it("never hibernates while the connection is held open: pi-env's pings are why it closes when idle", async () => {
		await holdLaptop(true);
		expect(await say("bash echo held")).toContain("held");
		const before = await debug();
		await sleep(20_000);
		expect((await debug()).instance).toBe(before.instance);
		expect(daemons()).toBe(1);
		await holdLaptop(false);
		// Going idle again, now with the usual wait.
		await say("bash true");
		await until(() => daemons() === 0, 10_000);
	});

	it("fails the call and kills its command when the link drops, and works on the next link", async () => {
		const answer = say("bash touch drop-start; sleep 5; touch drop-end");
		await until(() => inProject("drop-start"));
		expect(daemons()).toBe(1);
		const links = linkedTimes();
		proxy.cut();
		await until(() => daemons() === 0, 3_000);
		expect(await answer).toMatch(/bash failed: .*link to the laptop dropped/s);
		await sleep(5_000);
		expect(inProject("drop-end")).toBe(false);
		expect(linkedTimes()).toBe(links + 1);
		expect(await say("bash echo after the drop")).toContain("after the drop");
	});

	it("fails the call and kills its command when `otto link` is killed, and works once it runs again", async () => {
		const line = "bash touch kill-start; sleep 5; touch kill-end";
		const cut = say(line).catch(() => {});
		await until(() => inProject("kill-start"));
		expect(daemons()).toBe(1);
		// Only the bridge, not its process group: its daemon sees its stdin end.
		bridge.child.kill("SIGKILL");
		await until(() => daemons() === 0, 3_000);
		await cut;
		await sleep(5_000);
		expect(inProject("kill-end")).toBe(false);

		// The bridge's journal kept the line: it is sent again under the same ID, and Otto replays its answer.
		type Message = { type: string; sayId?: string; text?: string };
		// Pings and pongs aren't JSON.
		const parse = (texts: string[]) =>
			texts.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text) as Message);
		const said = parse(proxy.fromBridge).find((message) => message.type === "say" && message.text === line);
		if (said?.sayId === undefined) throw new Error("the killed command's line was never sent");
		const before = proxy.fromOtto.length;
		await startBridge();
		const replayed = () =>
			parse(proxy.fromOtto.slice(before)).find((message) => message.type === "answer" && message.sayId === said.sayId);
		await until(() => replayed() !== undefined);
		expect(replayed()?.text).toMatch(/bash failed: .*link to the laptop dropped/s);
		expect(await say("bash echo after the kill")).toContain("after the kill");
	});
});
