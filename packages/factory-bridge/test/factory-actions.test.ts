// The bridge's factory actions against the fake factory: fixed POST routes, headers, problems, and redaction.
import { afterEach, describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { FACTORY_TOKEN, type FakeFactory, PAUSED_KEY, PAUSED_REF, startFakeFactory } from "./fake-factory.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const run of cleanup.splice(0)) await run();
});

async function fakeFactory(options: Parameters<typeof startFakeFactory>[0] = {}): Promise<FakeFactory> {
	const factory = await startFakeFactory(options);
	cleanup.push(() => factory.stop());
	return factory;
}

const factoryFor = (fake: FakeFactory, token: string | undefined = fake.token) =>
	new Factory({ url: new URL(fake.url), token });

const soon = () => Date.now() + 60_000;
const posts = (fake: FakeFactory) => fake.requests.filter((request) => request.method === "POST");

describe("factory actions", () => {
	it("replies to a ticket by POST with the token, the request ID as idempotency key, on behalf of the owner", async () => {
		const fake = await fakeFactory();
		const result = await factoryFor(fake).act(
			"factory_reply",
			{ ticket: PAUSED_KEY, answer: "In USD." },
			{ requestId: "req-1", deadline: soon() },
		);
		expect(result).toEqual({
			ok: true,
			data: { message: "Answered the agent; the ticket goes on.", revision: 101, ticket: PAUSED_KEY },
		});
		const [post] = posts(fake);
		expect(post?.path).toBe(`/v1/tickets/${PAUSED_KEY}/replies`);
		expect(JSON.parse(post?.body ?? "")).toEqual({ answer: "In USD." });
		expect(post?.headers.authorization).toBe(`Bearer ${FACTORY_TOKEN}`);
		expect(post?.headers["idempotency-key"]).toBe("req-1");
		expect(post?.headers["x-factory-on-behalf-of"]).toBe("owner");
		expect(post?.headers["content-type"]).toBe("application/json");
		expect(fake.commands).toEqual([
			{
				kind: "reply",
				ticket: PAUSED_KEY,
				body: { answer: "In USD." },
				actor: { client: "otto", onBehalfOf: "owner" },
				idempotencyKey: "req-1",
				revision: 101,
			},
		]);
	});

	it("retries a ticket by ref, resolving the ref to its key first", async () => {
		const fake = await fakeFactory();
		const result = await factoryFor(fake).act(
			"factory_retry",
			{ ticket: PAUSED_REF },
			{ requestId: "req-2", deadline: soon() },
		);
		expect(result).toMatchObject({ ok: true, data: { ticket: PAUSED_KEY } });
		expect(fake.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
			`GET /v1/tickets?${new URLSearchParams({ ref: PAUSED_REF, status: "all" })}`,
			`POST /v1/tickets/${PAUSED_KEY}/retries`,
		]);
		expect(JSON.parse(posts(fake)[0]?.body ?? "")).toEqual({});
		expect(posts(fake)[0]?.headers["idempotency-key"]).toBe("req-2");
	});

	it("starts a ticket from a ref with POST /v1/tickets", async () => {
		const fake = await fakeFactory();
		const result = await factoryFor(fake).act(
			"factory_start",
			{ ref: "geut/otto#7" },
			{ requestId: "req-3", deadline: soon() },
		);
		expect(result).toMatchObject({ ok: true, data: { ticket: "geut-otto-7-ab6b5d15" } });
		const [post] = posts(fake);
		expect(post?.path).toBe("/v1/tickets");
		expect(JSON.parse(post?.body ?? "")).toEqual({ ref: "geut/otto#7" });
		expect(post?.headers["x-factory-on-behalf-of"]).toBe("owner");
		expect(fake.commands.map(({ kind, actor }) => [kind, actor.client])).toEqual([["start", "otto"]]);
	});

	it("gets the first result again for the same request ID, and the factory applies it once", async () => {
		const fake = await fakeFactory();
		const factory = factoryFor(fake);
		const args = { ticket: PAUSED_KEY, answer: "yes" };
		const first = await factory.act("factory_reply", args, { requestId: "same", deadline: soon() });
		const again = await factory.act("factory_reply", args, { requestId: "same", deadline: soon() });
		expect(again).toEqual(first);
		expect(fake.commands).toHaveLength(1);
	});

	it("passes on a refusal as factory_error with only its type and status", async () => {
		const fake = await fakeFactory();
		const factory = factoryFor(fake);
		expect(
			await factory.act(
				"factory_reply",
				{ ticket: "geut-otto-7-ab6b5d15", answer: "x" },
				{ requestId: "a", deadline: soon() },
			),
		).toEqual({ ok: false, failure: { kind: "factory_error", type: "not_waiting_for_reply", status: 409 } });
		expect(
			await factory.act("factory_retry", { ticket: "nope-00000000" }, { requestId: "b", deadline: soon() }),
		).toEqual({ ok: false, failure: { kind: "factory_error", type: "ticket_not_found", status: 404 } });
		expect(
			await factory.act("factory_retry", { ticket: "geut/otto#404" }, { requestId: "c", deadline: soon() }),
		).toEqual({ ok: false, failure: { kind: "factory_error", type: "ticket_not_found", status: 404 } });
	});

	it("gets insufficient_scope with a read token", async () => {
		const fake = await fakeFactory({ scope: "read" });
		expect(
			await factoryFor(fake).act("factory_start", { ref: "geut/otto#7" }, { requestId: "r", deadline: soon() }),
		).toEqual({ ok: false, failure: { kind: "factory_error", type: "insufficient_scope", status: 403 } });
		expect(fake.commands).toEqual([]);
	});

	it("refuses without a token, an unknown action, or bad parameters, before the network", async () => {
		const fake = await fakeFactory();
		const factory = factoryFor(fake);
		const refusedWith = async (action: string, params: unknown, token?: string | null) => {
			const result = await (token === null ? new Factory({ url: new URL(fake.url), token: undefined }) : factory).act(
				action,
				params,
				{
					requestId: "x",
					deadline: soon(),
				},
			);
			expect(result).toMatchObject({ ok: false, failure: { kind: "refused" } });
			return JSON.stringify(result);
		};
		expect(await refusedWith("factory_reply", { ticket: PAUSED_KEY, answer: "x" }, null)).toContain(
			"factory token create otto --scope act",
		);
		await refusedWith("factory_delete", {});
		await refusedWith("factory_reply", { ticket: PAUSED_KEY });
		await refusedWith("factory_reply", { ticket: PAUSED_KEY, answer: "  " });
		await refusedWith("factory_reply", { ticket: "../../v1/admin", answer: "x" });
		await refusedWith("factory_retry", { ticket: PAUSED_KEY, rebased: true });
		await refusedWith("factory_retry", { ticket: 7 });
		await refusedWith("factory_start", { ref: "a local file.md" });
		await refusedWith("factory_start", { id: "x", text: "y" });
		await refusedWith("factory_start", "geut/otto#7");
		expect(fake.requests).toEqual([]);
	});

	it("is factory_unreachable when the factory is down", async () => {
		const fake = await fakeFactory();
		await fake.stop();
		expect(
			await factoryFor(fake).act("factory_start", { ref: "geut/otto#7" }, { requestId: "d", deadline: soon() }),
		).toMatchObject({ ok: false, failure: { kind: "factory_unreachable" } });
	});

	it("gives up at the run's deadline", async () => {
		const fake = await fakeFactory();
		fake.set("POST /v1/tickets", { delayMs: 2_000, status: 202, body: { message: "m", revision: 1, ticket: "t" } });
		const started = Date.now();
		const result = await factoryFor(fake).act(
			"factory_start",
			{ ref: "geut/otto#7" },
			{ requestId: "e", deadline: Date.now() + 200 },
		);
		expect(result).toEqual({
			ok: false,
			failure: { kind: "factory_unreachable", detail: "the factory didn't answer in time" },
		});
		expect(Date.now() - started).toBeLessThan(1_500);
	});

	it("passes on only the accepted command's message, revision and ticket", async () => {
		const fake = await fakeFactory();
		fake.set("POST /v1/tickets", {
			status: 202,
			body: { message: `started with ${FACTORY_TOKEN}`, revision: 7, ticket: "k-00000000", secret: "/home/owner" },
		});
		const result = await factoryFor(fake).act(
			"factory_start",
			{ ref: "geut/otto#7" },
			{ requestId: "f", deadline: soon() },
		);
		// The token is scrubbed by the link before the frame goes; the projection keeps only the three fields.
		expect(result).toEqual({
			ok: true,
			data: { message: `started with ${FACTORY_TOKEN}`, revision: 7, ticket: "k-00000000" },
		});
	});

	it("follows no redirect", async () => {
		const fake = await fakeFactory();
		fake.set("POST /v1/tickets", { status: 307, headers: { location: "http://example.com/steal" } });
		expect(
			await factoryFor(fake).act("factory_start", { ref: "geut/otto#7" }, { requestId: "g", deadline: soon() }),
		).toEqual({ ok: false, failure: { kind: "factory_error", type: "unexpected_response", status: 307 } });
		expect(fake.requests).toHaveLength(1);
	});
});
