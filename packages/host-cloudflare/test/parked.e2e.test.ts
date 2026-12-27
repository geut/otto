// End to end for parked calls: a real workerd under `wrangler dev` hosts Otto (scripted model), the real `otto link`
// runs Otto's requests against the fake factory and on this machine, through a proxy that can withhold the bridge's
// results or cut the link right after one. A Chord client says the owner's lines and reads Otto's answers; it is
// released while a call is parked to let the object hibernate. Each command counts its runs in a file.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type Host, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	FACTORY_TOKEN,
	type FakeFactory,
	PAUSED_KEY,
	PAUSED_REF,
	startFakeFactory,
} from "../../factory-bridge/test/fake-factory.ts";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, sleep, start, wranglerBin } from "./processes.ts";

type Parked = { requestId: string; action: string; deadline: number; sent: boolean };
type Debug = {
	instance: string;
	secondOpinions: number;
	lastVerdict: { kind: string } | null;
	bridges: number;
	received: string[];
	parked: Parked[];
	harnessWake: { active: boolean; at?: number };
};

describe("Otto's parked calls complete whatever happens to the link or the object meanwhile", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let host: ReturnType<typeof start>;
	let bridge: ReturnType<typeof start> | undefined;
	let state: string;
	/** Each command appends its marker here when it runs. */
	let runsFile: string;
	let client: Host<OttoPrincipal> | undefined;
	let conversation: Reference<typeof Conversation> | undefined;
	/** Between `otto link` and workerd: it can withhold the bridge's results, or cut the link after one. */
	let proxy: LinkProxy;

	const debug = async () => (await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as Debug;
	const lines = () => conversation?.entries.value ?? [];
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(lines())}`);
			await sleep(100);
		}
	};
	/** How many times the command with `marker` ran. */
	const runs = (marker: string) => {
		let text = "";
		try {
			text = readFileSync(runsFile, "utf8");
		} catch {}
		return text.split("\n").filter((line) => line === marker).length;
	};
	/** A command that counts its run under `marker`, then does `then`. */
	const counted = (marker: string, then = `echo ${marker} finished`) => `echo ${marker} >> ${runsFile}; ${then}`;
	/** Otto's answer that contains `text`, once it shows. */
	const answer = async (text: string, timeoutMs = 30_000) => {
		await until(() => lines().some((line) => line.who === "otto" && line.text.includes(text)), text, timeoutMs);
		return lines().filter((line) => line.who === "otto" && line.text.includes(text));
	};
	/** Wait until Otto holds a parked request, and return it. */
	const parked = async (what: string) => {
		let found: Parked | undefined;
		await until(async () => {
			const { parked: requests, harnessWake } = await debug();
			found = requests[0];
			// Parked: the call sleeps, so nothing runs in the object meanwhile.
			return found !== undefined && !harnessWake.active;
		}, what);
		return found as Parked;
	};
	/** How many times the running `otto link` has linked to Otto. */
	const linkedTimes = () => (bridge?.output() ?? "").split("linked to Otto at").length - 1;
	const frames = (from: string[], type: string, requestId: string) =>
		from.filter((frame) => frame.includes(`"type":"${type}"`) && frame.includes(requestId));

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
	const startBridge = async () => {
		const started = start({ name: "otto link", args: [cli, "link"], env });
		bridge = started;
		children.push(started);
		await started.until("following the factory's events");
		await started.until("linked to Otto");
	};
	/** Stop `otto link` as the owner would (Ctrl-C). */
	const stopBridge = async () => {
		const running = bridge;
		if (running === undefined || running.child.exitCode !== null) return;
		const exited = new Promise((resolve) => running.child.once("exit", resolve));
		running.kill("SIGINT");
		await exited;
		bridge = undefined;
	};
	/** Hold Otto's Conversation over a Chord link straight to the object, as the phone does. */
	const holdConversation = async () => {
		client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
	};
	const releaseConversation = async () => {
		conversation?.release();
		await client?.close(BACKGROUND_CONTEXT);
		conversation = undefined;
		client = undefined;
	};
	/** The owner says a line; it is admitted, and nothing waits on its answer. */
	const say = async (text: string) => {
		if (conversation === undefined) throw new Error("no Conversation held");
		await conversation.say({ text }, BACKGROUND_CONTEXT);
	};
	/**
	 * Move the Harness's clock ahead so the parked call's deadline is `inMs` away, and return when the object's alarm now
	 * fires. Nothing resumes Otto: the real alarm wakes the parked call at its deadline.
	 */
	const bringDeadlineNear = async (request: Parked, inMs: number) => {
		const { harnessNow } = (await debug()) as Debug & { harnessNow: number };
		const response = await fetch(
			`http://127.0.0.1:${port}/debug/harness-clock?ms=${request.deadline - harnessNow - inMs}`,
		);
		expect(response.status).toBe(200);
		return ((await response.json()) as { alarm: number }).alarm;
	};

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		const work = mkdtempSync(join(tmpdir(), "otto-runs-"));
		dirs.push(state, home, work);
		runsFile = join(work, "runs.log");
		factory = await startFakeFactory();
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = {
			OTTO_HOME: home,
			OTTO_URL: proxy.url,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
		};
		await startHost();
		await startBridge();
		await holdConversation();
	});

	beforeEach(() =>
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		}),
	);

	afterAll(async () => {
		await releaseConversation().catch(() => {});
		for (const child of children) child.kill();
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("replies to a paused ticket through the factory as client otto, on the owner's behalf, and says what the factory said", async () => {
		await say(`reply to ${PAUSED_REF}: yes, in USD`);
		const [reply] = await answer("factory_reply answered");
		expect(reply?.text).toContain("Answered the agent; the ticket goes on.");
		expect(reply?.text).toContain(PAUSED_KEY);
		const posts = factory.requests.filter((request) => request.method === "POST");
		expect(posts.map(({ path }) => path)).toEqual([`/v1/tickets/${PAUSED_KEY}/replies`]);
		expect(posts[0]?.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
		expect(posts[0]?.headers["x-factory-on-behalf-of"]).toBe("owner");
		expect(factory.commands).toHaveLength(1);
		expect(factory.commands[0]).toMatchObject({
			kind: "reply",
			ticket: PAUSED_KEY,
			body: { answer: "yes, in USD" },
			actor: { client: "otto", onBehalfOf: "owner" },
		});
		// Its idempotency key is the parked call's request ID, the one Otto sent the `run` under.
		const key = factory.commands[0]?.idempotencyKey ?? "";
		expect(frames(proxy.fromOtto, "run", key)).toHaveLength(1);
		// The token never crossed the link.
		expect([...proxy.fromBridge, ...proxy.fromOtto].join("\n")).not.toContain(FACTORY_TOKEN);
		expect((await debug()).parked).toEqual([]);
	});

	it("completes a call made while otto link is stopped once it starts, running the command once", async () => {
		await stopBridge();
		await say(`run ${counted("offline")}`);
		const request = await parked("the call parked with no bridge");
		expect(request).toMatchObject({ action: "command", sent: false });
		expect(frames(proxy.fromOtto, "run", request.requestId)).toEqual([]);

		await startBridge();
		await answer("offline finished");
		expect(runs("offline")).toBe(1);
		expect(frames(proxy.fromOtto, "run", request.requestId)).toHaveLength(1);
		expect((await debug()).parked).toEqual([]);
	});

	it("completes a call whose link was cut after the command ran, once the bridge reconnects, running it once", async () => {
		proxy.cutOnResult = true;
		await say(`run ${counted("cut")}`);
		await until(() => proxy.withheld.some((frame) => frame.includes("cut finished")), "the result cut off");
		const [withheld = ""] = proxy.withheld.filter((frame) => frame.includes("cut finished"));
		const { requestId } = JSON.parse(withheld) as { requestId: string };

		await answer("cut finished");
		expect(runs("cut")).toBe(1);
		// Otto sent the run again after the bridge's new welcome, and the bridge answered from its journal.
		expect(frames(proxy.fromOtto, "run", requestId)).toHaveLength(2);
		expect(frames(proxy.fromBridge, "result", requestId)).toHaveLength(2);
		expect(bridge?.output()).toContain("link closed");
	});

	it("keeps a parked call's result through an otto link restart, and runs nothing twice", async () => {
		proxy.holdResults = true;
		await say(`run ${counted("restart")}`);
		await until(() => proxy.withheld.some((frame) => frame.includes("restart finished")), "the result held back");
		const request = await parked("the call parked, its result held back");
		expect(request.sent).toBe(true);

		await stopBridge();
		proxy.holdResults = false;
		await startBridge();
		await answer("restart finished");
		expect(runs("restart")).toBe(1);
		expect(frames(proxy.fromOtto, "run", request.requestId)).toHaveLength(2);
		expect((await debug()).parked).toEqual([]);
	});

	it("sends no acknowledgment to a bridge socket that replaced the result's before saying hello", async () => {
		// Each result is delivered 3 s after it comes: the socket it came on is replaced meanwhile.
		expect((await fetch(`http://127.0.0.1:${port}/debug/delay-results?ms=3000`)).status).toBe(204);
		try {
			await say(`run ${counted("replaced")}`);
			await until(() => proxy.fromBridge.some((frame) => frame.includes("replaced finished")), "the result sent");
			const [result = ""] = proxy.fromBridge.filter((frame) => frame.includes("replaced finished"));
			const { requestId } = JSON.parse(result) as { requestId: string };
			// The bridge goes, and a new bridge socket comes, straight to workerd, saying nothing.
			const running = bridge;
			const exited = new Promise((resolve) => running?.child.once("exit", resolve));
			running?.kill();
			await exited;
			bridge = undefined;
			const silent = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
			const heard: string[] = [];
			silent.onmessage = (event) => heard.push(String(event.data));
			await new Promise((resolve, reject) => {
				silent.onopen = resolve;
				silent.onerror = reject;
			});
			// The delivery happens while the silent socket is the only bridge socket: the call completes, no ack goes.
			await answer("replaced finished");
			await sleep(500);
			expect(heard.filter((frame) => frame.includes('"type":"ack"'))).toEqual([]);
			expect(frames(proxy.fromOtto, "ack", requestId)).toEqual([]);
			expect((await debug()).parked).toEqual([]);
			silent.close();
		} finally {
			await fetch(`http://127.0.0.1:${port}/debug/delay-results?ms=0`);
		}
		expect(runs("replaced")).toBe(1);
		await startBridge();
	});

	it("completes a call parked while workerd is killed, after workerd and the bridge are back, running it once", async () => {
		// The result never reaches the killed workerd: held back until the replacement instance is up.
		proxy.holdResults = true;
		await say(`run ${counted("evicted")}`);
		await until(() => proxy.withheld.some((frame) => frame.includes("evicted finished")), "the result held back");
		const request = await parked("the call parked, its result held back");
		const before = await debug();
		const linked = linkedTimes();

		await releaseConversation();
		await stopHost();
		proxy.holdResults = false;
		await startHost();
		await until(() => linkedTimes() > linked, "the bridge linked again", 60_000);
		// The replacement instance resent the run, got the kept result, and delivered it to the same parked call.
		await until(() => frames(proxy.fromOtto, "ack", request.requestId).length > 0, "Otto's acknowledgment");
		expect(frames(proxy.fromOtto, "ack", request.requestId)).toEqual([
			JSON.stringify({ type: "ack", requestId: request.requestId, outcome: "delivered" }),
		]);
		expect(frames(proxy.fromOtto, "run", request.requestId)).toHaveLength(2);
		await holdConversation();
		await answer("evicted finished");
		expect(runs("evicted")).toBe(1);
		const after = await debug();
		expect(after.instance).not.toBe(before.instance);
		expect(after.received.filter((frame) => frame.includes(request.requestId))).toHaveLength(1);
		expect(after.parked).toEqual([]);
	});

	it("says at the deadline that a call made with no bridge linked was never sent and did not run", async () => {
		await stopBridge();
		await say(`run within 1 min: ${counted("never")}`);
		const request = await parked("the call parked with no bridge");
		expect(request.sent).toBe(false);

		const armed = Date.now();
		const alarm = await bringDeadlineNear(request, 3_000);
		expect(alarm).toBeLessThanOrEqual(armed + 3_500);
		// Not answered before the deadline: only the alarm wakes it.
		await sleep(1_000);
		expect(lines().some((line) => line.text.includes("never sent"))).toBe(false);
		const [deadline] = await answer("It was never sent, it did not run.", 20_000);
		expect(deadline?.text).toContain("laptop_run failed: deadline: no factory bridge was linked within 1 min.");
		expect((await debug()).parked).toEqual([]);

		// The bridge links after the deadline: it gets only the call's cancel, and the command never runs.
		await startBridge();
		await until(() => frames(proxy.fromOtto, "cancel", request.requestId).length > 0, "the cancel");
		await sleep(1_000);
		expect(frames(proxy.fromOtto, "run", request.requestId)).toEqual([]);
		expect(runs("never")).toBe(0);
	});

	it("says at the deadline that a command whose result never came back was sent, its outcome unknown", async () => {
		proxy.holdResults = true;
		await say(`run within 1 min: ${counted("unknown")}`);
		await until(() => proxy.withheld.some((frame) => frame.includes("unknown finished")), "the result held back");
		const request = await parked("the call parked, its result held back");
		expect(request.sent).toBe(true);

		const armed = Date.now();
		const alarm = await bringDeadlineNear(request, 3_000);
		expect(alarm).toBeLessThanOrEqual(armed + 3_500);
		await sleep(1_000);
		expect(lines().some((line) => line.text.includes("outcome is unknown"))).toBe(false);
		const [deadline] = await answer("its outcome is unknown", 20_000);
		expect(deadline?.text).toContain(
			"laptop_run failed: deadline: no result came back within 1 min. It was sent, no result came back, its outcome is unknown",
		);
		proxy.holdResults = false;
		expect(runs("unknown")).toBe(1);
		expect((await debug()).parked).toEqual([]);
	});

	it("wakes the hibernated object with the bridge's result, and completes the call", async () => {
		const cancels = () => proxy.fromOtto.filter((frame) => frame.includes('"type":"cancel"'));
		const cancelled = cancels();
		// Of the calls withdrawn above.
		expect(cancelled).not.toEqual([]);
		await say(`run ${counted("hibernated", "sleep 25; echo hibernated finished")}`);
		const request = await parked("the call parked while the command runs");
		const before = await debug();
		// Nothing holds the object awake: no Chord link, no open request. The bridge's socket stays open, hibernatable.
		await releaseConversation();
		await until(() => frames(proxy.fromBridge, "result", request.requestId).length > 0, "the command's result", 40_000);
		await until(() => frames(proxy.fromOtto, "ack", request.requestId).length > 0, "Otto's acknowledgment");
		const after = await debug();
		// A new instance on the same bridge socket: the object hibernated while the call was parked, and the result woke it.
		expect(after.instance).not.toBe(before.instance);
		// The call isn't judged again, and what was counted and decided outlives the instance.
		expect(before.secondOpinions).toBeGreaterThan(0);
		expect(after.secondOpinions).toBe(before.secondOpinions);
		expect(before.lastVerdict).toMatchObject({ kind: "agreed" });
		expect(after.lastVerdict).toEqual(before.lastVerdict);
		expect(after.bridges).toBe(1);
		const received = after.received.slice(before.received.length);
		expect(received.some((frame) => frame.includes('"type":"hello"'))).toBe(false);
		expect(received.some((frame) => frame.includes('"type":"result"'))).toBe(true);
		// The new instance sent the bridge the withdrawn calls' cancels again, with no hello from it.
		expect(cancels().slice(cancelled.length)).toContain(cancelled.at(-1));
		expect(after.parked).toEqual([]);
		expect(frames(proxy.fromOtto, "ack", request.requestId)[0]).toContain('"outcome":"delivered"');

		await holdConversation();
		await answer("hibernated finished");
		expect(runs("hibernated")).toBe(1);
	}, 90_000);
});
