// End to end for the bridge following the factory's events: the real `otto link` CLI, linked to a fake Otto, following
// a fake factory's event stream. Checks the judgment events it records, `otto status`, and that it resumes after its
// revision when stopped and started again, with the token nowhere it shouldn't be.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	attentionItem,
	FACTORY_TOKEN,
	type FakeFactory,
	setTicket,
	setTicketUnreachable,
	startFakeFactory,
} from "./fake-factory.ts";
import { type FakeOtto, startFakeOtto } from "./fake-otto.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0).reverse()) await run();
});

function cleanEnv(env: Record<string, string>): NodeJS.ProcessEnv {
	const base = { ...process.env };
	for (const name of Object.keys(base)) if (name.startsWith("OTTO_")) delete base[name];
	return { ...base, ...env };
}

const QUESTION = "geut-otto-8-3e8e6d10";
const FAILED = "geut-otto-5-12345678";
const LIMIT = "geut-otto-6-87654321";
const ACTIVE = "geut-otto-7-ab6b5d15";

async function setUp() {
	const ottoServer: FakeOtto = await startFakeOtto();
	const factory: FakeFactory = await startFakeFactory();
	const home = mkdtempSync(join(tmpdir(), "otto-"));
	const env = {
		OTTO_HOME: home,
		OTTO_URL: ottoServer.url,
		OTTO_FACTORY_URL: factory.url,
		OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
	};
	cleanup.push(
		() => ottoServer.stop(),
		() => factory.stop(),
		() => rmSync(home, { recursive: true, force: true }),
	);
	let output = "";
	/** Start `otto link` without waiting on it. */
	const spawnLink = () => {
		let own = "";
		const child = spawn(process.execPath, [cli, "link"], { env: cleanEnv(env) });
		child.stdout.on("data", (chunk) => (own += chunk));
		child.stderr.on("data", (chunk) => (own += chunk));
		const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
		cleanup.push(async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
		});
		return { child, exited, output: () => own };
	};
	const link = async () => {
		const child = spawn(process.execPath, [cli, "link"], { env: cleanEnv(env) });
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		const stop = async () => {
			if (child.exitCode === null && child.signalCode === null) {
				(child as ChildProcess).kill("SIGTERM");
				await exited;
			}
		};
		cleanup.push(stop);
		await vi.waitFor(() => expect(output).toContain("following the factory's events"), {
			timeout: 10_000,
			interval: 50,
		});
		return { stop };
	};
	const status = async () =>
		(
			(await promisify(execFile)(process.execPath, [cli, "status"], { env: cleanEnv(env) }).catch(
				(error: { stdout: string }) => error,
			)) as { stdout: string }
		).stdout;
	const file = () => JSON.parse(readFileSync(join(home, "events.json"), "utf8"));
	const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 50 });
	const ticketReads = (key: string) => factory.requests.filter(({ path }) => path === `/v1/tickets/${key}`).length;
	return { ottoServer, factory, home, link, spawnLink, status, file, until, ticketReads, output: () => output };
}

describe("otto link follows the factory's events", () => {
	it("records judgments and their latest confirmations, shows them in status, and resumes after a restart", async () => {
		const { ottoServer, factory, home, link, status, file, until, ticketReads, output } = await setUp();
		factory.emit("card", null); // before the first run: not handled, the stream starts from now
		const first = await link();
		await until(() => expect(file().revision).toBe(1));

		setTicket(factory, QUESTION, {
			status: "waiting_for_user",
			attention: [attentionItem("q1", "agent_question")],
		});
		setTicket(factory, ACTIVE, { status: "active" });
		factory.emit("runtime_terminal", QUESTION);
		factory.emit("validation_finished", QUESTION); // a sibling on the same state
		factory.emit("start", ACTIVE); // routine
		factory.emit("card", null); // never read
		await until(() => expect(file().revision).toBe(5));
		expect(
			file().judgments.map(({ revision, ticket, kind }: Record<string, unknown>) => [revision, ticket, kind]),
		).toEqual([
			[2, QUESTION, "question"],
			[3, QUESTION, "question"],
		]);
		expect(file().judgments[1].confirmation).toBe(true);
		expect(file().judgments[0].data.ticket).toMatchObject({ key: QUESTION, status: "waiting_for_user" });
		expect(file().judgments[0].data.attention).toEqual([
			{ kind: "agent_question", status: "open", question: "agent_question q1?" },
		]);
		expect(await status()).toMatch(/^events following, last revision 5, 2 judgment events wait$/m);

		// Stopped while the factory emits events; started again, it handles each of them once, and none before.
		await first.stop();
		const readsBefore = { question: ticketReads(QUESTION), active: ticketReads(ACTIVE) };
		setTicket(factory, FAILED, { status: "failed" });
		setTicket(factory, LIMIT, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		factory.emit("worktree_failed", FAILED);
		factory.emit("stop", LIMIT);
		factory.emit("validation_finished", QUESTION); // still the same question: a newer confirmation
		await link();
		await until(() => expect(file().revision).toBe(8));
		expect(
			file().judgments.map(({ revision, ticket, kind }: Record<string, unknown>) => [revision, ticket, kind]),
		).toEqual([
			[2, QUESTION, "question"],
			[6, FAILED, "failure"],
			[7, LIMIT, "limit"],
			[8, QUESTION, "question"],
		]);
		expect(file().judgments[3].confirmation).toBe(true);
		expect(ticketReads(QUESTION) - readsBefore.question).toBe(1);
		expect(ticketReads(ACTIVE) - readsBefore.active).toBe(0);
		expect(await status()).toMatch(/^events following, last revision 8, 4 judgment events wait$/m);

		const streams = factory.requests.filter(({ path }) => path.startsWith("/v1/events"));
		expect(streams.map(({ path }) => path)).toEqual(["/v1/events", "/v1/events?since=5"]);
		for (const request of factory.requests) {
			expect(request.method).toBe("GET");
			expect(request.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
			expect(request.path).not.toContain(FACTORY_TOKEN);
		}
		expect(statSync(join(home, "events.json")).mode & 0o777).toBe(0o600);
		const shown = [readFileSync(join(home, "events.json"), "utf8"), output(), await status()].join("\n");
		expect(shown).not.toContain(FACTORY_TOKEN);
		// Otto gets each run's handshake and directory, whether the bridge reaches the factory, the judgment events, and
		// Factory views after its welcome and routine events; this one never acknowledges the judgment events, so they
		// all wait.
		expect(new Set(ottoServer.received.map((frame) => JSON.parse(frame).type))).toEqual(
			new Set(["hello", "project", "factory_reach", "judgment", "view"]),
		);
		expect(ottoServer.received.join("\n")).not.toContain(FACTORY_TOKEN);
	});

	it("reconnects after a drop and while the factory can't read a ticket, missing nothing", async () => {
		const { factory, link, status, file, until } = await setUp();
		await link();
		await until(() => expect(factory.streams).toBe(1));
		factory.dropStreams();
		setTicket(factory, FAILED, { status: "resume_failed" });
		factory.emit("runtime_terminal", FAILED);
		await until(() => expect(file().revision).toBe(1));

		setTicketUnreachable(factory, LIMIT);
		factory.emit("stop", LIMIT);
		await until(() => expect(status()).resolves.toMatch(/^events reconnecting, last revision 1,/m));
		expect(file().revision).toBe(1);
		setTicket(factory, LIMIT, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		await until(() => expect(file().revision).toBe(2));
		expect(file().judgments.map(({ kind }: { kind: string }) => kind)).toEqual(["failure", "limit"]);
		expect(await status()).toMatch(/^events following, last revision 2, 2 judgment events wait$/m);
	});

	it("records an event once though its first ticket read was answered half before a change and half after", async () => {
		const { factory, link, status, file, until, output } = await setUp();
		await link();
		await until(() => expect(file().revision).toBe(0));
		// The runs are answered while the factory doesn't know the ticket, its detail once it has failed.
		const answerDetail = factory.hold(`/v1/tickets/${FAILED}`);
		const resume = factory.hold("/v1/events?since=0");
		factory.emit("stop", FAILED);
		const asked = (path: string) => factory.requests.some((request) => request.path === path);
		await until(() => expect(asked(`/v1/tickets/${FAILED}/runs?limit=200`)).toBe(true));
		await until(() => expect(asked(`/v1/tickets/${FAILED}`)).toBe(true));
		setTicket(factory, FAILED, { status: "failed" });
		answerDetail();
		await until(() => expect(output()).toContain("the factory answered 404 unexpected_response; trying again"));
		expect(file()).toMatchObject({ revision: 0, judgments: [] });
		resume();
		await until(() => expect(file().revision).toBe(1));
		expect(file().judgments.map(({ kind }: { kind: string }) => kind)).toEqual(["failure"]);
		expect(await status()).toMatch(/^events following, last revision 1, 1 judgment event waits$/m);
	});

	it("restarted while a ticket read is in flight, the old run writes nothing over the new one's state", async () => {
		const { factory, link, file, until, status } = await setUp();
		const first = await link();
		await until(() => expect(factory.streams).toBe(1));
		setTicket(factory, QUESTION, { status: "failed" });
		factory.set(`/v1/tickets/${QUESTION}`, { delayMs: 1_500, body: {} });
		factory.emit("stop", QUESTION);
		await until(() => expect(factory.requests.some(({ path }) => path === `/v1/tickets/${QUESTION}`)).toBe(true));
		// Stopped mid-read, and started again at once.
		const stopping = first.stop();
		setTicket(factory, QUESTION, { status: "failed" });
		setTicket(factory, LIMIT, { status: "paused", attention: [attentionItem("l1", "policy_limit")] });
		factory.emit("stop", LIMIT);
		await stopping;
		await link();
		await until(() => expect(file().revision).toBe(2));
		// Past the old read's answer: the new run's state still stands.
		await new Promise((resolve) => setTimeout(resolve, 1_800));
		expect(file().revision).toBe(2);
		expect(file().judgments.map(({ ticket, kind }: Record<string, unknown>) => [ticket, kind])).toEqual([
			[QUESTION, "failure"],
			[LIMIT, "limit"],
		]);
		expect(await status()).toMatch(/^events following, last revision 2, 2 judgment events wait$/m);
	});

	it("after a crash, of two otto links started together exactly one follows the events", async () => {
		const { factory, home, spawnLink, file, until, status } = await setUp();
		const crashed = spawnLink();
		await until(() => expect(crashed.output()).toContain("following the factory's events"));
		await until(() => expect(file().revision).toBe(0));
		crashed.child.kill("SIGKILL");
		await crashed.exited;
		// Its lock file and socket are left behind.
		const { existsSync } = await import("node:fs");
		expect(existsSync(join(home, "events.json.lock"))).toBe(true);
		expect(existsSync(join(home, "link.sock"))).toBe(true);

		const racers = [spawnLink(), spawnLink()];
		const loser = await Promise.race(racers.map(async (racer) => ({ racer, code: await racer.exited })));
		expect(loser.code).toBe(1);
		expect(loser.racer.output()).toContain("in use by another otto link");
		const winner = racers.find((racer) => racer !== loser.racer);
		await until(() => expect(winner?.output()).toContain("following the factory's events"));
		expect(winner?.child.exitCode).toBeNull();

		setTicket(factory, FAILED, { status: "failed" });
		factory.emit("stop", FAILED);
		await until(() => expect(file().revision).toBe(1));
		expect(factory.streams).toBe(1);
		expect(await status()).toMatch(/^events following, last revision 1, 1 judgment event waits$/m);
	});
});
