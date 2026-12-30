// End to end for what Otto tells its owner of the factory unasked: a real workerd under `wrangler dev` hosts Otto
// (scripted model), and the real `otto link` (through a proxy that can cut its link) follows the fake factory. Nobody
// holds the Conversation while things happen: each test reads it afterwards, over a Chord link of its own.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	startFakeFactory,
	ticketSummary,
} from "../../factory-bridge/test/fake-factory.ts";
import { type LinkProxy, startLinkProxy } from "./link-proxy.ts";
import { cli, config, freePort, root, sleep, start, wranglerBin } from "./processes.ts";

const key = (n: number) => `geut-otto-${n}-0badc0de`;
const issue = (n: number) => `https://github.com/geut/otto/issues/${n}`;
const pull = (n: number) => `https://github.com/geut/otto/pull/${n}`;
const issueLink = (n: number) => `[Open the issue](${issue(n)})`;
const pullLink = (n: number) => `[Open the pull request](${pull(n)})`;
const ANSWER = "Next step: answer the agent's question in the factory.";
const HELD = "Held for today's budget: Otto didn't look into it. Ask about it if you want it looked into.";

describe("Otto tells what changed in the factory, unasked", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let env: Record<string, string>;
	let factory: FakeFactory;
	let proxy: LinkProxy;
	let host: ReturnType<typeof start>;
	let bridge: ReturnType<typeof start>;

	const otto = async (...args: string[]) =>
		(
			await promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, ...env } }).catch(
				(error: { stdout: string }) => error,
			)
		).stdout;
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { modelCalls: number; received: string[] };
	const until = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(await lines())}`);
			await sleep(100);
		}
	};
	/** Read the Conversation as a client that comes now and goes. */
	const visit = async <T>(read: (conversation: Reference<typeof Conversation>) => T | Promise<T>) => {
		const client = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		try {
			const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
			// The lines the model wrote come a moment after the rest, once their origin is read.
			await sleep(200);
			const seen = await read(conversation);
			conversation.release();
			return seen;
		} finally {
			await client.close(BACKGROUND_CONTEXT);
		}
	};
	const lines = () => visit(({ entries }) => entries.value.filter(({ who }) => who === "otto").map(({ text }) => text));
	/** Otto's lines that name ticket `n`. */
	const about = async (n: number) => (await lines()).filter((line) => line.includes(`[Ticket geut/otto#${n} `));

	/** The factory's open tickets. */
	const tickets = new Map<number, ReturnType<typeof ticketSummary>>();
	let updates = 0;
	/** Set ticket `n` in the factory, in its list and by key. No event says so. */
	const put = (
		n: number,
		status: string,
		attention: unknown[] = [],
		pullRequest: { url: string } | null = null,
		{ detail, ...more }: Record<string, unknown> & { detail?: Record<string, unknown> } = {},
	) => {
		updates += 1;
		const updatedAt = new Date(Date.parse("2026-12-18T10:00:00.000Z") + updates * 1_000).toISOString();
		const fields = {
			displayRef: `geut/otto#${n}`,
			title: `Ticket ${n}`,
			status,
			statusReason: status === "failed" ? "The agent crashed." : null,
			needsUser: status !== "active" && status !== "queued",
			sourceRef: issue(n),
			pullRequest,
			...more,
		};
		setTicket(factory, key(n), { status, attention, updatedAt, fields: { ...fields, ...detail } });
		tickets.set(n, ticketSummary(key(n), updatedAt, fields));
		factory.listOpen([...tickets.values()]);
	};
	const asks = (n: number) => [attentionItem(`q${n}-${updates}`, "agent_question")];
	const viewCount = async () => (await debug()).received.filter((frame) => frame.startsWith('{"type":"view"')).length;
	/** Wait for a view that shows the factory as it is now: the read under way may be from before. */
	const nextView = async () => {
		const before = await viewCount();
		await until(async () => (await viewCount()) >= before + 2, "two more views");
	};
	/** A ticket whose issue URL is only in its detail, as its source. */
	const sourceOnly = (n: number) => ({ sourceRef: `geut/otto#${n}`, detail: { source: { url: issue(n) } } });
	/** Change the factory and wait for what follows with no view read meanwhile, so an event tells of it first. */
	const beforeAnyView = async (change: () => void, then: () => Promise<void>) => {
		const release = factory.hold("/v1/agents");
		try {
			change();
			await then();
		} finally {
			release();
		}
	};
	const open = () =>
		visit(
			({ needsYou }) =>
				JSON.parse(JSON.stringify(needsYou.value)) as Array<{ id: string; options: unknown[]; reasoning: string }>,
		);
	const runFrames = () => proxy.fromOtto.filter((frame) => frame.includes('"type":"run"'));
	const exited = (child: ReturnType<typeof start>) => {
		const gone = new Promise((resolve) => child.child.once("exit", resolve));
		child.kill();
		return gone;
	};
	const startHost = async () => {
		const flags = { "--ip": "127.0.0.1", "--port": `${port}`, "--inspector-port": `${await freePort()}` };
		host = start({
			name: "wrangler dev",
			args: [
				...[wranglerBin, "dev", "-c", config, "--persist-to", state, "--show-interactive-dev-session=false"],
				...Object.entries(flags).flat(),
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};
	const startBridge = async (more: Record<string, string> = {}) => {
		bridge = start({ name: "otto link", args: [cli, "link"], env: { ...env, ...more } });
		children.push(bridge);
		await bridge.until("linked to Otto");
		await bridge.until("following the factory's events");
	};

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		factory = await startFakeFactory();
		factory.listOpen([]);
		proxy = await startLinkProxy(() => ({ host: "127.0.0.1", port }));
		env = {
			OTTO_HOME: home,
			OTTO_URL: proxy.url,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
			OTTO_ROUTINE_EVERY_MS: "1000",
			OTTO_RECONCILE_EVERY_MS: "1500",
		};
		await startHost();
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
		await factory?.stop();
		await proxy?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("tells once of a blocked ticket and of a handoff that no event told, with no model call", async () => {
		const { modelCalls } = await debug();
		put(11, "waiting_for_user", asks(11));
		await until(async () => (await about(11)).length > 0, "the question");
		put(12, "ready_for_handoff", [], { url: pull(12) });
		await until(async () => (await about(12)).length > 0, "the handoff");
		await nextView();
		expect(await about(11)).toEqual([
			`[Ticket geut/otto#11 an agent asks a question: "agent_question q11-0?".]\n${ANSWER}\n${issueLink(11)}`,
		]);
		expect(await about(12)).toEqual([
			`[Ticket geut/otto#12 is ready for handoff.]\nNext step: review the pull request and merge it.\n${pullLink(12)}`,
		]);
		expect((await debug()).modelCalls).toBe(modelCalls);
	});

	it("tells once of a blocked ticket and of a handoff that an event told, whichever source is first", async () => {
		put(13, "failed");
		factory.emit("runtime_terminal", key(13));
		put(14, "ready_for_handoff", [], { url: pull(14) });
		factory.emit("runtime_terminal", key(14));
		await until(async () => (await about(13)).length > 0 && (await about(14)).length > 0, "both");
		await nextView();
		const [failure, handoff] = [await about(13), await about(14)];
		expect(failure).toHaveLength(1);
		expect(failure[0]).toContain("Next step: look at why it stopped, then retry it in the factory.");
		expect(failure[0]).toContain(issueLink(13));
		expect(handoff).toHaveLength(1);
		expect(handoff[0]).toContain("Next step: review the pull request and merge it.");
		expect(handoff[0]).toContain(pullLink(14));
	});

	it("adds no line for routine transitions, nor for a failed ticket that is updated", async () => {
		const before = await lines();
		put(15, "queued");
		await nextView();
		put(15, "active");
		factory.emit("start", key(15));
		put(13, "failed");
		factory.emit("runtime_terminal", key(13));
		await nextView();
		expect(await lines()).toEqual(before);
	});

	it("tells once that a blocker is over, across later views, a replay, a bridge restart and an Otto restart", async () => {
		const question = tickets.get(11);
		put(11, "active");
		await until(async () => (await about(11)).length === 2, "the clearing");
		const told = await about(11);
		expect(told[1]).toBe(
			`[Ticket geut/otto#11 moved on: its question no longer waits on you.]\nNext step: nothing to answer; check its progress when it suits you.\n${issueLink(11)}`,
		);
		expect(question).toBeDefined();
		await exited(bridge);
		factory.emit("runtime_terminal", key(11));
		await startBridge();
		await nextView();
		expect(await about(11)).toEqual(told);
		await exited(host);
		await startHost();
		await bridge.until("Otto can't be reached");
		factory.emit("runtime_terminal", key(11));
		await until(async () => (await viewCount()) > 0, "the bridge back");
		await nextView();
		expect(await about(11)).toEqual(told);
	});

	it("tells of what changed while the link was down, in one line", async () => {
		await exited(bridge);
		put(16, "waiting_for_user", asks(16));
		put(17, "paused", [attentionItem("l17", "policy_limit")]);
		put(12, "active");
		await startBridge();
		await until(async () => (await about(16)).length > 0, "the update");
		await nextView();
		const [line, ...more] = await about(16);
		expect(more).toEqual([]);
		expect(line).toMatch(/^3 changes in the factory:\n\n/);
		expect(line).toContain(issueLink(16));
		expect(await about(17)).toEqual([line]);
		expect(line).toContain("[Ticket geut/otto#12 moved on: its handoff no longer waits on you.]");
	});

	it("tells of a change once a cut link is back", async () => {
		proxy.cut();
		put(18, "failed");
		await until(async () => (await about(18)).length > 0, "the failure");
		await nextView();
		expect(await about(18)).toHaveLength(1);
	});

	it("never takes a factory it can't read, or a ticket past the detail cap, as a blocker that is over", async () => {
		const before = await lines();
		put(18, "active");
		factory.set("/v1/agents", { destroy: true });
		await sleep(4_000);
		expect(await lines()).toEqual(before);
		factory.unset("/v1/agents");
		factory.set("/v1/agents", { body: { items: [] } });
		await until(async () => (await about(18)).length === 2, "the clearing, once read whole");

		// 20 asking tickets listed before #16: its details are left unread, whatever they say.
		const asking = tickets.get(16);
		const listed = [...tickets.values()];
		const crowd = Array.from({ length: 20 }, (_, i) => {
			const n = 100 + i;
			put(n, "waiting_for_user");
			const summary = tickets.get(n);
			tickets.delete(n);
			return summary as ReturnType<typeof ticketSummary>;
		});
		factory.listOpen([...crowd, ...listed]);
		await nextView();
		const frames = (await debug()).received.filter((frame) => frame.startsWith('{"type":"view"'));
		const { view } = JSON.parse(frames.at(-1) ?? "") as { view: { tickets: Array<{ key: string; waiting: unknown }> } };
		expect(view.tickets.find((ticket) => ticket.key === asking?.key)?.waiting).toBe("unknown");
		expect(await about(16)).toHaveLength(1);
		factory.listOpen(listed);
		await nextView();
		expect(await about(16)).toHaveLength(1);
	});

	it("tells by initiative's band", async () => {
		await otto("say", "/character initiative 10");
		put(21, "ready_for_handoff", [], { url: pull(21) });
		put(22, "waiting_for_user", asks(22));
		await until(async () => (await about(22)).length > 0, "the question at 10");
		put(22, "active");
		await nextView();
		expect(await about(21)).toEqual([]);
		expect(await about(22)).toEqual([expect.stringMatching(/^\[Ticket [^\n]*\n\[Open the issue\]\([^\n]*$/)]);

		await otto("say", "/character initiative 30");
		put(23, "ready_for_handoff", [], { url: pull(23) });
		await until(async () => (await about(23)).length > 0, "the handoff at 30");
		expect((await about(23))[0]).toContain("Next step: review the pull request and merge it.");
		put(23, "active");
		await nextView();
		expect(await about(23)).toHaveLength(1);

		await otto("say", "/character initiative 50");
		put(24, "failed");
		await until(async () => (await about(24)).length > 0, "the failure at 50");
		put(24, "active");
		await until(async () => (await about(24)).length === 2, "its clearing");
	});

	it("leaves an open Needs you, with its options, when its ticket is resolved in the factory", async () => {
		put(25, "waiting_for_user", asks(25));
		await until(async () => (await about(25)).length > 0, "the question");
		await otto("say", "unsure geut/otto#25");
		const [asked] = await open();
		expect(asked?.options.length).toBeGreaterThan(1);
		put(25, "active");
		await until(async () => (await about(25)).some((line) => line.includes("moved on")), "the clearing");
		expect(await open()).toEqual([asked]);
		await otto("say", `/answer ${asked?.id} 2`);
		expect(await open()).toEqual([]);
	});

	it("never brings back a blocker that is over by an event whose ticket was read before", async () => {
		put(41, "waiting_for_user", asks(41));
		await until(async () => (await about(41)).length > 0, "the question");
		const runs = `/v1/tickets/${key(41)}/runs?limit=200`;
		const release = factory.hold(runs);
		factory.emit("runtime_terminal", key(41));
		await until(() => factory.requests.some(({ path }) => path === runs), "the event's reads");
		// The detail, asked for beside the runs, is answered: the question, still open.
		await sleep(200);
		put(41, "active");
		await until(async () => (await about(41)).length === 2, "the clearing");
		const told = await about(41);
		release();
		const late = (frame: string) => frame.startsWith('{"type":"judgment"') && frame.includes(key(41));
		await until(async () => (await debug()).received.some(late), "the late judgment event");
		await nextView();
		expect(await about(41)).toEqual(told);
	});

	it("never brings back a blocker that is over by an event on an update of it that no view showed", async () => {
		put(45, "failed");
		await until(async () => (await about(45)).length > 0, "the failure");
		const runs = `/v1/tickets/${key(45)}/runs?limit=200`;
		const release = factory.hold(runs);
		await beforeAnyView(
			() => {
				put(45, "failed");
				factory.emit("runtime_terminal", key(45));
			},
			async () => {
				await until(() => factory.requests.some(({ path }) => path === runs), "the event's reads");
				await sleep(200);
				put(45, "active");
			},
		);
		await until(async () => (await about(45)).length === 2, "the clearing");
		const told = await about(45);
		release();
		const late = (frame: string) => frame.startsWith('{"type":"judgment"') && frame.includes(key(45));
		await until(async () => (await debug()).received.some(late), "the late judgment event");
		await nextView();
		expect(await about(45)).toEqual(told);
	});

	it("tells of a blocker that opened after a view, though its event's read began before the view", async () => {
		put(47, "active");
		await nextView();
		const detail = `/v1/tickets/${key(47)}`;
		const release = factory.hold(detail);
		factory.emit("runtime_terminal", key(47));
		await until(() => factory.requests.some(({ path }) => path === detail), "the event's read");
		// Views of the ticket still going on, while the read waits.
		await nextView();
		await beforeAnyView(
			() => {
				put(47, "waiting_for_user", asks(47));
				release();
			},
			async () => {
				await until(async () => (await about(47)).length > 0, "the question");
				put(47, "active");
			},
		);
		await until(async () => (await about(47)).length === 2, "the clearing");
		await nextView();
		expect(await about(47)).toEqual([
			expect.stringContaining("an agent asks a question"),
			expect.stringContaining("no longer waits on you"),
		]);
	});

	it.each([
		{ n: 50, status: "waiting_for_user", kind: "agent_question", initial: "none" },
		{ n: 51, status: "paused", kind: "policy_limit", initial: "none" },
		{ n: 52, status: "paused", kind: "policy_limit", initial: "view" },
		{ n: 53, status: "paused", kind: "policy_limit", initial: "judgment" },
	])(
		"never tells of an older question after a newer $kind (initial report: $initial)",
		async ({ n, status, kind, initial }) => {
			const blocker = [attentionItem("newer", kind)];
			if (initial === "judgment") {
				await beforeAnyView(
					() => {
						put(n, status, blocker);
						factory.emit("runtime_terminal", key(n));
					},
					() => until(async () => (await about(n)).length === 1, "the first blocker judgment"),
				);
			} else if (initial === "view") {
				put(n, status, blocker);
				await until(async () => (await about(n)).length === 1, "the blocker reported by a view");
			} else {
				put(n, "active");
			}
			await nextView();
			const detail = `/v1/tickets/${key(n)}`;
			const asked = (path: string) => factory.requests.filter((request) => request.path.startsWith(path)).length;
			const details = asked(detail);
			// The view's first listing is done once it asks for the detail; its second then waits for the agents alone.
			const releaseDetail = factory.hold(detail);
			put(n, "waiting_for_user", [attentionItem("older", "agent_question")]);
			await until(() => asked(detail) > details, "the view's detail read");
			const listings = asked("/v1/tickets?status=open");
			const releaseAgents = factory.hold("/v1/agents");
			releaseDetail();
			await until(() => asked("/v1/tickets?status=open") > listings, "the second listing");
			await sleep(200);
			put(n, status, blocker);
			const revision = factory.emit("runtime_terminal", key(n));
			await until(
				() => proxy.fromOtto.includes(JSON.stringify({ type: "judged", revision })),
				"the newer judgment acknowledged",
			);
			if (initial === "judgment") {
				const observed = (await debug()).received.find((frame) => {
					if (!frame.startsWith('{"type":"judgment"')) return false;
					const event = JSON.parse(frame) as { type: string; revision?: number; confirmation?: boolean };
					return event.type === "judgment" && event.revision === revision && event.confirmation === true;
				});
				expect(observed).toBeDefined();
			}
			await until(async () => (await about(n)).length > 0, "the newer blocker");
			const told = await about(n);
			expect(told).toEqual([expect.stringContaining(`${kind} newer?`)]);
			const newest = (await debug()).received.length;
			releaseAgents();
			const late = (frame: string) => frame.startsWith('{"type":"view"') && frame.includes("agent_question older?");
			await until(async () => (await debug()).received.slice(newest).some(late), "the delayed view");
			await nextView();
			expect(await about(n)).toEqual(told);
		},
	);

	it("tells of a blocker that opens and of one that is over after a restart with the bridge's clock set back", async () => {
		put(48, "active");
		put(49, "failed");
		await until(async () => (await about(49)).length > 0, "the failure");
		await nextView();
		await exited(bridge);
		put(49, "active");
		const early = "const%20now=Date.now;Date.now=()=>now()-3600000";
		await startBridge({ NODE_OPTIONS: `--import=data:text/javascript,${early}` });
		await until(async () => (await about(49)).length === 2, "the clearing");
		await beforeAnyView(
			() => {
				put(48, "waiting_for_user", asks(48));
				factory.emit("runtime_terminal", key(48));
			},
			async () => {
				await until(async () => (await about(48)).length > 0, "the question");
				put(48, "active");
			},
		);
		await until(async () => (await about(48)).length === 2, "the question's clearing");
		// The clock is right again, and the earlier events come once more.
		await exited(bridge);
		await startBridge();
		factory.emit("runtime_terminal", key(48));
		factory.emit("runtime_terminal", key(49));
		await nextView();
		expect(await about(48)).toHaveLength(2);
		expect(await about(49)).toHaveLength(2);
	});

	it("tells of an event in one line, though the model writes before and after a read", async () => {
		await beforeAnyView(
			() => {
				put(46, "failed", [], null, { title: "Ticket 46 [look]" });
				factory.emit("runtime_terminal", key(46));
			},
			// The model's read of the factory waits too, so nothing shows before the views go on.
			() => until(async () => (await debug()).received.some((frame) => frame.includes(key(46))), "the event"),
		);
		await until(async () => (await about(46)).length > 0, "the failure");
		await nextView();
		const [line, ...more] = (await lines()).slice((await lines()).findIndex((text) => text.includes("geut/otto#46 ")));
		expect(more).toEqual([]);
		expect(line).toMatch(/\]\nLet me check\.\n[\s\S]*factory_status (answered|failed)/);
		expect(line?.endsWith(`\n${issueLink(46)}`)).toBe(true);
	});

	it("still tells of an event, once, when the model fails without a word", async () => {
		await beforeAnyView(
			() => {
				put(42, "failed", [], null, { title: "Ticket 42 [no words]" });
				factory.emit("runtime_terminal", key(42));
			},
			() => until(async () => (await about(42)).length > 0, "the failure"),
		);
		await nextView();
		expect(await about(42)).toEqual([
			`[Ticket geut/otto#42 failed (status failed): "The agent crashed.".]\nNext step: look at why it stopped, then retry it in the factory.\n${issueLink(42)}`,
		]);
	});

	it("links an issue whose URL only the ticket's detail has, from a view and from an event", async () => {
		put(43, "waiting_for_user", asks(43), null, sourceOnly(43));
		await until(async () => (await about(43)).length > 0, "the question");
		expect((await about(43))[0]?.endsWith(`\n${issueLink(43)}`)).toBe(true);
		await beforeAnyView(
			() => {
				put(44, "waiting_for_user", asks(44), null, sourceOnly(44));
				factory.emit("runtime_terminal", key(44));
			},
			() => until(async () => (await about(44)).length > 0, "the event's post"),
		);
		expect((await about(44))[0]?.endsWith(`\n${issueLink(44)}`)).toBe(true);
	});

	it("takes no factory action nobody asked for, however high initiative, until the owner says go ahead", async () => {
		await otto("say", "/character initiative 90");
		await beforeAnyView(
			() => {
				put(9, "failed", [], null, { title: "Ticket 9 [retry]" });
				factory.emit("runtime_terminal", key(9));
			},
			() => until(async () => (await open()).length > 0, "the Needs you"),
		);
		const [asked] = await open();
		await nextView();
		expect(runFrames()).toEqual([]);
		expect(factory.commands).toEqual([]);
		// The run ended with the call, without a word: the event is told all the same.
		expect(await about(9)).toEqual([expect.stringContaining(issueLink(9))]);
		expect(await otto("say", "/audit")).toContain(
			`factory_retry: nobody asked for it, so the owner decides; sent to the owner as Needs you ${asked?.id}, not answered yet`,
		);
		await otto("say", `/answer ${asked?.id} 1`);
		await until(() => factory.commands.length > 0, "the retry");
		await nextView();
		expect(factory.commands).toMatchObject([{ kind: "retry", ticket: key(9) }]);
		expect(runFrames()).toHaveLength(1);
		expect(await open()).toEqual([]);
	});

	it("takes the same action when the owner's own line asks for it, on the Second opinion's agreement", async () => {
		expect(await otto("say", `retry ${key(9)}`)).toContain("factory_retry answered");
		expect(factory.commands).toMatchObject([
			{ kind: "retry", ticket: key(9) },
			{ kind: "retry", ticket: key(9) },
		]);
		expect(runFrames()).toHaveLength(2);
		expect(await open()).toEqual([]);
		expect((await otto("say", "/audit")).split("\n").find((line) => line.includes("factory_retry"))).toContain(
			"factory_retry: Second opinion agreed; ran",
		);
	});

	it("takes no factory action from a screenshot's caption until the owner says go ahead", async () => {
		// The other ticket the fake factory acts on.
		const ticket = "geut-otto-7-ab6b5d15";
		const image = new Uint8Array(readFileSync(new URL("../../core/test/fixtures/screenshot.png", import.meta.url)));
		const request = { image, type: "image/png" as const, note: `retry ${ticket}`, requestId: crypto.randomUUID() };
		expect(await visit((conversation) => conversation.sayImage(request, BACKGROUND_CONTEXT))).toEqual({
			result: "said",
		});
		await until(async () => (await open()).length > 0, "the Needs you");
		const [asked] = await open();
		expect(asked?.reasoning).toContain("Factory actions from an image or its caption need your go-ahead.");
		expect(await otto("say", "/audit")).toContain(
			`factory_retry: it came from an image or its caption, so the owner decides; sent to the owner as Needs you ${asked?.id}, not answered yet`,
		);
		expect(runFrames()).toHaveLength(2);
		await otto("say", `/answer ${asked?.id} 1`);
		await until(() => factory.commands.length > 2, "the retry");
		expect(factory.commands.slice(2)).toMatchObject([{ kind: "retry", ticket }]);
		expect(await open()).toEqual([]);
	});

	it("still tells past the daily budget, with the next step and the link, and no model call", async () => {
		await otto("say", "/budget 1");
		const { modelCalls } = await debug();
		put(31, "waiting_for_user", asks(31));
		await until(async () => (await about(31)).length > 0, "the question");
		put(32, "ready_for_handoff", [], { url: pull(32) });
		await until(async () => (await about(32)).length > 0, "the handoff");
		put(31, "active");
		await until(async () => (await about(31)).length === 2, "the clearing");
		for (const line of await about(31)) expect(line).toMatch(/\nNext step: [^\n]+\n\[Open the issue\]\(/);
		expect((await about(32))[0]).toContain(pullLink(32));
		expect((await debug()).modelCalls).toBe(modelCalls);

		// With no view to come first, an event's post is held, and ends the same way.
		await exited(bridge);
		env.OTTO_ROUTINE_EVERY_MS = "600000";
		env.OTTO_RECONCILE_EVERY_MS = "600000";
		await startBridge();
		await until(async () => (await otto("status")).includes("following"), "the bridge");
		await sleep(2_000);
		put(33, "waiting_for_user", asks(33), null, sourceOnly(33));
		factory.emit("runtime_terminal", key(33));
		await until(async () => (await about(33)).length > 0, "the held post");
		expect((await about(33))[0]).toMatch(/^\[Ticket geut\/otto#33 an agent asks a question: "[^"]*"\.\]\n/);
		expect((await about(33))[0]?.endsWith(`\n${HELD}\n${ANSWER}\n${issueLink(33)}`)).toBe(true);
		expect((await debug()).modelCalls).toBe(modelCalls);
	});

	it("sent the factory no action through any of it but the two the owner let through and the one they asked for", () => {
		expect(runFrames()).toHaveLength(3);
		expect(factory.requests.filter(({ method }) => method !== "GET")).toHaveLength(3);
	});
});
