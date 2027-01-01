// Otto's writes to Notion, through the gate with a scripted Second opinion, on a fake Notion: what is sent, what Otto
// says about each answer, and what the audit log keeps.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryReads } from "../src/factory.ts";
import { type GitHubReads, NO_GITHUB } from "../src/github.ts";
import { notionClient } from "../src/notion.ts";
import { Otto } from "../src/otto.ts";
import { type JudgmentEvent, toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels, type ScriptedToolCall, SECOND_OPINION_MODEL } from "../src/testing.ts";

const TOKEN = "ntn_1234567890secretSECRETsecretabcdefghijklmnopqrstuv";
const ID = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
const UUID = "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const PAGE_URL = `https://app.notion.com/p/${ID}`;
const BOT = "b0b0b0b0-0000-4000-8000-000000000000";
const ME = "GET /v1/users/me";
const PAGE = `GET /v1/pages/${UUID}`;
const POST = "POST /v1/comments";
const LIST = "GET /v1/comments";
const LISTED = `${LIST}?block_id=${UUID}&page_size=100`;

type Request = {
	method: string;
	path: string;
	body: { markdown?: string; properties?: object } | undefined;
	redirect: unknown;
};
type Answer = (requests: readonly Request[]) => Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const me = (owner: string) => () => json({ object: "user", id: BOT, type: "bot", bot: { owner: { type: owner } } });
const page =
	(over: object = {}) =>
	() =>
		json({
			object: "page",
			id: UUID,
			created_time: "2026-12-01T10:00:00.000Z",
			last_edited_time: "2026-12-20T18:30:00.000Z",
			in_trash: false,
			url: PAGE_URL,
			parent: { type: "workspace", workspace: true },
			properties: { Name: { id: "title", type: "title", title: [{ plain_text: "Plan" }] } },
			...over,
		});
const comment = (id: string, text: string, by = BOT) => ({
	object: "comment",
	id,
	discussion_id: "d1",
	created_by: { object: "user", id: by },
	rich_text: [{ type: "text", plain_text: text }],
});
const list = (...results: object[]) => json({ object: "list", results, has_more: false, next_cursor: null });
const posted: Answer = () => json(comment("c-new", "Done."));
/** Never answers: the client's timeout ends it. */
const hang: Answer = () => new Promise(() => {});
const sent = (requests: readonly Request[]) => requests.some(({ method }) => method === "POST");
const SHARED: Record<string, Answer> = { [ME]: me("workspace"), [PAGE]: page(), [LIST]: () => list() };

const cleanup: Otto[] = [];
afterEach(async () => {
	for (const otto of cleanup.splice(0)) await otto.close();
});

/** Otto on a fake Notion that answers `<method> <path>` (a route without a query answers any), else its 404. */
async function openOtto(
	routes: Record<string, Answer> = {},
	settings: object = {},
	{
		script = [],
		...reads
	}: { script?: ScriptedToolCall[]; github?: GitHubReads; factory?: FactoryReads; dailyBudgetTokens?: number } = {},
) {
	const requests: Request[] = [];
	const seen: TranscriptContext[] = [];
	const opinions: TranscriptContext[] = [];
	const answers = { ...SHARED, ...routes };
	const notion = notionClient({
		timeoutMs: 50,
		token: TOKEN,
		fetch: (input, init) => {
			const { pathname, search } = new URL(input);
			const body = init.body === undefined ? undefined : JSON.parse(init.body as string);
			requests.push({ method: init.method ?? "", path: `${pathname}${search}`, body, redirect: init.redirect });
			const answer = answers[`${init.method} ${pathname}`];
			return new Promise((resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				Promise.resolve(answer?.(requests) ?? json({ code: "object_not_found" }, 404)).then(resolve, reject);
			});
		},
		...settings,
	});
	const storage = new MemoryStorage();
	/** All that was ever committed: entries and documents. */
	const written: string[] = [];
	const commit = storage.commit.bind(storage);
	storage.commit = (batches, ...rest) => {
		written.push(JSON.stringify(batches));
		return commit(batches, ...rest);
	};
	const otto = await Otto.open({
		storage,
		models: echoModels({
			requests: seen,
			secondOpinions: opinions,
			toolCalls: [
				...script,
				...["notion_comment", "notion_update_page", "notion_edit_content", "notion_page"].map((tool) => ({
					line: new RegExp(`^${tool} \\{`),
					tool,
					// As a model that repeats the token, which no line said to Otto holds by then.
					args: (line: string) => JSON.parse(line.slice(tool.length + 1).replaceAll("{token}", TOKEN)),
				})),
			],
		}),
		model: ECHO_MODEL,
		secondOpinion: SECOND_OPINION_MODEL,
		wakeHost: async () => {},
		notion,
		...reads,
	});
	cleanup.push(otto);
	const say = async (text: string) => {
		const outcome = await otto.say({ sayId: toSayId(crypto.randomUUID()), text });
		if (outcome.kind !== "answer") throw new Error(JSON.stringify(outcome));
		return outcome.text;
	};
	const call = (args: JsonObject, tool = "notion_comment") => say(`${tool} ${JSON.stringify(args)}`);
	const latest = async () => (await otto.auditRecords({ limit: 1 }))[0];
	const routesSent = () => requests.map(({ method, path }) => `${method} ${path}`);
	const posts = () => requests.filter(({ method }) => method !== "GET");
	const stored = async () => {
		const { items } = await storage.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT);
		const pages = await Promise.all(
			items.map(({ id }) => storage.scanEntries({ conversationId: id }, 100, undefined, BACKGROUND_CONTEXT)),
		);
		return JSON.stringify([
			pages.map(({ items }) => items),
			await otto.auditRecords({ limit: 50 }),
			await otto.needsYou(),
		]);
	};
	return { otto, say, call, latest, requests, routesSent, posts, seen, opinions, stored, written };
}

const DONE = { page: ID, comment: "Done." };

describe("commenting on a page", () => {
	it("posts it once the Second opinion agrees, after checking the connection and the page, and says so", async () => {
		const { call, latest, routesSent, requests, posts, opinions } = await openOtto({ [POST]: posted });
		const text = await call({ ...DONE, page: `https://www.notion.so/geut/Plan-${ID}?pvs=4` });
		expect(text).toContain(`Commented on the Notion page "Plan", as Otto's integration. url: ${PAGE_URL}`);
		expect(opinions).toHaveLength(1);
		expect(routesSent()).toEqual([ME, PAGE, LISTED, POST]);
		// Nothing names an author.
		expect(posts()[0]?.body).toEqual({ parent: { page_id: UUID }, markdown: "Done." });
		expect(requests.every(({ redirect }) => redirect === "manual")).toBe(true);
		const { verdict, outcome } = (await latest()) ?? {};
		expect([verdict?.kind, outcome]).toEqual(["agreed", { kind: "ran", isError: false }]);
	});

	it("sends nothing when the Second opinion disagrees, and posts once on the owner's go-ahead", async () => {
		const { otto, call, latest, requests, posts } = await openOtto({ [POST]: posted });
		const args = { ...DONE, comment: "[disagree]" };
		expect(await call(args)).toContain("Let Otto run notion_comment with ");
		expect(requests).toEqual([]);
		expect((await latest())?.outcome.kind).toBe("needs_you");
		const [item] = await otto.needsYou();
		expect(item?.reasoning).toContain("Otto's reason: The owner asked for it.");
		expect(item?.reasoning).toContain("That goes too far.");
		await otto.answer(item?.id ?? "", "1");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		expect(await call(args)).toContain("Commented on the Notion page");
		expect(await latest()).toMatchObject({ verdict: { kind: "owner_approved" }, outcome: { kind: "ran" } });
		expect(await call(args)).toContain("That let it through once, and it was used.");
		expect(posts()).toHaveLength(1);
	});

	it.each<[string, Record<string, Answer>, JsonObject, RegExp]>([
		["a page not shared", { [PAGE]: () => json({}, 404) }, DONE, /not_shared: .*isn't shared.*To share it: /],
		["a page in the trash", { [PAGE]: page({ in_trash: true }) }, DONE, /in_trash: /],
		[
			"a page Notion doesn't say is out of the trash",
			{ [PAGE]: page({ in_trash: undefined }) },
			DONE,
			/unexpected_shape/,
		],
		["a page that can't be read", { [PAGE]: () => json({}, 503) }, DONE, /notion_unavailable: /],
		["a person's token", { [ME]: me("user") }, DONE, /refused_connection: /],
		["a rejected token", { [ME]: () => json({}, 401) }, DONE, /unauthorized: /],
		["a bot with no ID", { [ME]: () => json({ type: "bot", bot: { owner: { type: "workspace" } } }) }, DONE, /shape/],
		["what isn't a Notion ID", {}, { ...DONE, page: `https://evil.example.com/${ID}` }, /refused_id: /],
	])("refuses %s, and posts nothing", async (_name, routes, args, why) => {
		const { call, latest, posts } = await openOtto({ [POST]: posted, ...routes });
		const text = await call(args);
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(posts()).toEqual([]);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(why) });
	});

	it("refuses a bad API origin with no request", async () => {
		const { call, requests } = await openOtto({}, { apiUrl: "http://example.com" });
		expect(await call(DONE)).toContain("refused_origin: ");
		expect(requests).toEqual([]);
	});

	it.each([
		[400, /notion_error: .*HTTP 400/],
		[401, /unauthorized: /],
		[403, /forbidden: Notion refused the write .*lacks the Insert comments capability/],
		[404, /not_shared: /],
		[409, /notion_error: .*HTTP 409/],
		[429, /rate_limited: /],
		[307, /redirected: /],
	])("on a %i says nothing was written, and neither looks nor sends it again", async (status, why) => {
		const { call, latest, routesSent } = await openOtto({ [POST]: () => json({}, status) });
		const text = await call(DONE);
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(routesSent()).toEqual([ME, PAGE, LISTED, POST]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	const ambiguous: Array<[string, Answer, RegExp]> = [
		["no answer in time", hang, /Notion didn't answer in time/],
		["a failed connection", () => Promise.reject(new Error("reset")), /the connection to Notion failed/],
		["a 502", () => json({}, 502), /HTTP 502/],
		["a 202", () => json({}, 202), /HTTP 202/],
		["a 200 that isn't JSON", () => new Response("<html>"), /expected shape/],
		["a 200 of another shape", () => json({ ok: true }), /expected shape/],
		["a 200 with another author", () => json(comment("c1", "Done.", "someone")), /expected shape/],
	];

	it.each(ambiguous)("on %s, finds the new comment, without a second POST", async (_name, answer) => {
		const { call, latest, routesSent } = await openOtto({
			[POST]: answer,
			[LIST]: (requests) => (sent(requests) ? list(comment("c-old", "Hi"), comment("c-new", "Done.")) : list()),
		});
		const text = await call(DONE);
		expect(text).toContain('Commented on the Notion page "Plan"');
		expect(routesSent()).toEqual([ME, PAGE, LISTED, POST, LISTED]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each(ambiguous)("on %s, says the outcome is unknown when it isn't there", async (_name, answer, why) => {
		const { call, latest, posts, routesSent } = await openOtto({ [POST]: answer });
		const text = await call(DONE);
		expect(text).toMatch(/failed: unknown: /);
		expect(text).toMatch(why);
		expect(text).toContain(`Check ${PAGE_URL}.`);
		expect(text).toContain("Don't make this call again");
		expect(text).not.toContain("Commented on");
		expect(posts()).toHaveLength(1);
		expect(routesSent()).toHaveLength(5);
		expect((await latest())?.outcome).toEqual({ kind: "unknown", reason: expect.stringMatching(why) });
	});

	it.each<[string, Answer]>([
		["one with the same text that was there before", () => list(comment("c-old", "Done."))],
		["someone else's", (requests) => (sent(requests) ? list(comment("c1", "Done.", "someone")) : list())],
		["another text", (requests) => (sent(requests) ? list(comment("c1", "Done!")) : list())],
		[
			"one it can't tell from those before, with more than Notion lists at once",
			(requests) =>
				sent(requests) ? list(comment("c1", "Done.")) : json({ object: "list", results: [], has_more: true }),
		],
		[
			"one it can't tell from those before, which it couldn't read",
			(requests) => (sent(requests) ? list(comment("c1", "Done.")) : json({}, 500)),
		],
	])("doesn't take %s for its comment", async (_name, listed) => {
		const { call, latest, posts } = await openOtto({ [POST]: hang, [LIST]: listed });
		expect(await call(DONE)).toContain("unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
		expect(posts()).toHaveLength(1);
	});

	const linked = (id: string, text: string, href: string) => ({
		...comment(id, text),
		rich_text: [{ type: "text", plain_text: text, href, annotations: { bold: false, color: "default" } }],
	});
	const bold = { ...comment("c1", "Done."), rich_text: [{ plain_text: "Done.", annotations: { bold: true } }] };

	it.each<[string, string, object[]]>([
		["a link's words", "[plan](https://example.com/draft)", [linked("c1", "plan", "https://example.com/final")]],
		["words that are a link there", "plan", [linked("c1", "plan", "https://example.com/final")]],
		["words that are bold there", "Done.", [bold]],
		["one of two alike", "Done.", [comment("c1", "Done."), comment("c2", "Done.")]],
	])("can't tell %s from another comment, so the outcome is unknown", async (_name, text, found) => {
		const { call, latest, posts } = await openOtto({
			[POST]: () => json({}, 502),
			[LIST]: (requests) => (sent(requests) ? list(...found) : list()),
		});
		expect(await call({ ...DONE, comment: text })).toContain("unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
		expect(posts()).toHaveLength(1);
	});

	it("of two at once whose links differ, reports only the one that landed", async () => {
		const [draft, final] = ["draft", "final"].map((to) => `[plan](https://example.com/${to})`);
		const landed: object[] = [];
		const { otto, say, posts } = await openOtto(
			{
				[POST]: async (requests) => {
					if (requests.at(-1)?.body?.markdown === draft) return json({}, 502);
					// It is there before its answer is.
					landed.push(linked("c-final", "plan", "https://example.com/final"));
					await new Promise((resolve) => setTimeout(resolve, 25));
					return json(landed[0]);
				},
				[LIST]: async () => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					return list(...landed);
				},
			},
			{},
			{
				script: [
					{
						line: /^both$/,
						tool: "notion_comment",
						args: { page: ID, comment: draft ?? "" },
						also: [{ tool: "notion_comment", args: { page: ID, comment: final ?? "" } }],
					},
				],
			},
		);
		const text = await say("both");
		expect(text.match(/failed: unknown: /g)).toHaveLength(1);
		expect(text.match(/Commented on/g)).toHaveLength(1);
		expect(posts()).toHaveLength(2);
		const records = await otto.auditRecords({ limit: 5 });
		const outcomeOf = (to: string) => records.find(({ args }) => args.includes(to))?.outcome;
		expect(outcomeOf("draft")?.kind).toBe("unknown");
		expect(outcomeOf("final")).toEqual({ kind: "ran", isError: false });
	});

	it("doesn't send an ambiguous one again in the same run, however the model names the page", async () => {
		const again = { page: `https://www.notion.so/geut/Plan-${ID}`, comment: " Done.\n", why: "It may be lost." };
		const { otto, call, say, posts, latest } = await openOtto(
			{ [POST]: () => json({}, 502) },
			{},
			{
				script: [
					{
						line: /^insist$/,
						tool: "notion_comment",
						args: DONE,
						next: [
							{ tool: "notion_comment", args: DONE },
							{ tool: "notion_comment", args: again },
						],
					},
				],
			},
		);
		expect(await say("insist")).toMatch(/already_sent: .*Nothing was written in Notion\./s);
		expect(posts()).toHaveLength(1);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome.kind);
		expect(outcomes).toEqual(["refused", "refused", "unknown"]);
		// The owner may ask for it again.
		await call(DONE);
		expect(posts()).toHaveLength(2);
		expect((await latest())?.outcome.kind).toBe("unknown");
	});

	it("lets the model make a refused one again in the same run", async () => {
		const { say, posts } = await openOtto(
			{
				[POST]: (requests) =>
					requests.filter(({ method }) => method === "POST").length > 1 ? json(comment("c", "Done.")) : json({}, 429),
			},
			{},
			{
				script: [
					{ line: /^retry$/, tool: "notion_comment", args: DONE, next: [{ tool: "notion_comment", args: DONE }] },
				],
			},
		);
		expect(await say("retry")).toContain("Commented on");
		expect(posts()).toHaveLength(2);
	});

	it("doesn't take one sent in an earlier run, which lands late, for the same one sent now", async () => {
		const { call, posts } = await openOtto({
			[POST]: () => json({}, 502),
			[LIST]: (requests) =>
				requests.filter(({ method }) => method === "POST").length > 1 ? list(comment("c-late", "Done.")) : list(),
		});
		await call(DONE);
		expect(await call(DONE)).toContain("failed: unknown: ");
		expect(posts()).toHaveLength(2);
	});

	it("doesn't take one sent earlier in other Markdown, which lands late, for the one sent now", async () => {
		const { call, posts, latest } = await openOtto({
			[POST]: () => json({}, 502),
			[LIST]: (requests) =>
				requests.filter(({ method }) => method === "POST").length > 1 ? list(comment("c-late", "Ship *now*.")) : list(),
		});
		await call({ ...DONE, comment: "Ship \\*now\\*." });
		expect(await call({ ...DONE, comment: "Ship *now*." })).toContain("failed: unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
		expect(posts()).toHaveLength(2);
	});

	it("confirms none by a look once it let go of one of unknown outcome, which may still land", async () => {
		const other = "3a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
		const otherUuid = "3a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
		let landed = false;
		let status = 502;
		const { call, latest, posts } = await openOtto(
			{
				[POST]: () => {
					landed = posts().length > 101;
					return json({}, status);
				},
				[`GET /v1/pages/${otherUuid}`]: page({ id: otherUuid }),
				[LIST]: () => (landed ? list(comment("c-late", "Ship *now*.")) : list()),
			},
			{},
			{ dailyBudgetTokens: 1_000_000_000 },
		);
		await call({ ...DONE, comment: "Ship \\*now\\*." });
		for (let n = 1; n < 100; n++) await call({ page: other, comment: `Note ${n}` });
		// The list is full: this one takes the first one's place, though it is refused.
		expect(posts()).toHaveLength(100);
		status = 403;
		expect(await call({ page: other, comment: "One more" })).toContain("forbidden: ");
		status = 502;
		expect(await call({ ...DONE, comment: "Ship *now*." })).toContain("failed: unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
		expect(posts()).toHaveLength(102);
	}, 30_000);

	it("doesn't send one again in the same run that a look found after a 502, and may in a later one", async () => {
		const landed: object[] = [];
		const { otto, say, call, posts } = await openOtto(
			{
				[POST]: () => {
					landed.push(comment(`c${landed.length}`, "Done."));
					return json({}, 502);
				},
				[LIST]: () => list(...landed),
			},
			{},
			{
				script: [
					{ line: /^insist$/, tool: "notion_comment", args: DONE, next: [{ tool: "notion_comment", args: DONE }] },
				],
			},
		);
		expect(await say("insist")).toMatch(/already_sent: .*found it on the page/);
		expect(posts()).toHaveLength(1);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome.kind);
		expect(outcomes).toEqual(["refused", "ran"]);
		expect(await call(DONE)).toContain("Commented on");
		expect(posts()).toHaveLength(2);
	});

	it.each<[string, JsonObject, RegExp]>([
		["an empty comment", { ...DONE, comment: "" }, /comment/],
		["no reason", { ...DONE, why: "" }, /why/],
		["no page, with a token in it", { comment: "Key {token}" }, /page/],
	])("records a call with %s as refused, once, and asks nobody", async (_name, args, why) => {
		const { otto, call, requests, opinions, stored } = await openOtto({ [POST]: posted });
		expect(await call(args)).toContain("notion_comment failed");
		const records = await otto.auditRecords({ limit: 5 });
		expect(records).toMatchObject([
			{
				tool: "notion_comment",
				verdict: { kind: "invalid", reason: expect.stringMatching(why) },
				outcome: { kind: "not_run" },
			},
		]);
		expect([requests, opinions]).toEqual([[], []]);
		expect(await stored()).not.toContain("secretSECRET");
	});

	it("without Read comments, posts all the same, and can't check an ambiguous one", async () => {
		const noRead = { [LIST]: () => json({}, 403) };
		// Notion then answers with the new comment's ID only.
		const fine = await openOtto({ ...noRead, [POST]: () => json({ object: "comment", id: "c-new" }) });
		expect(await fine.call(DONE)).toContain("Commented on the Notion page");
		const lost = await openOtto({ ...noRead, [POST]: hang });
		expect(await lost.call(DONE)).toMatch(/unknown: .*couldn't check whether it was done/);
		expect(lost.posts()).toHaveLength(1);
	});

	it("links the page by its ID when Notion gives no web address for it", async () => {
		const { call } = await openOtto({ [POST]: posted, [PAGE]: page({ url: "javascript:alert(1)" }) });
		expect(await call(DONE)).toContain(`url: https://www.notion.so/${ID}`);
	});
});

const SOURCE_UUID = "4a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const SOURCE = `GET /v1/data_sources/${SOURCE_UUID}`;
const PATCH = `PATCH /v1/pages/${UUID}`;
const options = (...names: string[]) => ({ options: names.map((name) => ({ id: `o-${name}`, name, color: "gray" })) });
/** A tracker's schema: one property of each type Otto sets, and some it doesn't. */
const SCHEMA: Record<string, { type: string; [key: string]: unknown }> = {
	Name: { id: "title", type: "title", title: {} },
	Notes: { type: "rich_text", rich_text: {} },
	Points: { type: "number", number: { format: "number" } },
	Done: { type: "checkbox", checkbox: {} },
	Size: { type: "select", select: options("S", "M") },
	Status: { type: "status", status: options("Todo", "Shipped") },
	Tags: { type: "multi_select", multi_select: options("api", "web", "docs") },
	Due: { type: "date", date: {} },
	Link: { type: "url", url: {} },
	Mail: { type: "email", email: {} },
	Phone: { type: "phone_number", phone_number: {} },
	Owner: { type: "people", people: {} },
	Blocks: { type: "relation", relation: {} },
	Files: { type: "files", files: {} },
	Total: { type: "formula", formula: {} },
	Odd: { type: "select", select: {} },
};
type Body = Record<string, Record<string, unknown>>;
/** A value as Notion gives it back, from how it is sent. */
const givenBack = (type: string, value: unknown): unknown => {
	const named = (one: { id: string }) => ({ ...one, name: one.id.slice(2), color: "gray" });
	if (type === "title" || type === "rich_text") {
		return (value as Array<{ text: { content: string } }>).map(({ text }) => ({
			type: "text",
			text,
			plain_text: text.content,
			href: null,
			annotations: { bold: false, color: "default" },
		}));
	}
	if (type === "multi_select") return (value as Array<{ id: string }>).map(named);
	if (value !== null && (type === "select" || type === "status")) return named(value as { id: string });
	if (value !== null && type === "date") return { end: null, time_zone: null, ...(value as object) };
	return value;
};
/** The row, with what its first `take` updates set; by default all of them. */
const row =
	(take = Number.POSITIVE_INFINITY): Answer =>
	(requests) => {
		const sent = requests.filter(({ method }) => method === "PATCH").slice(0, take);
		const properties: Record<string, unknown> = {
			Name: { id: "title", type: "title", title: [{ type: "text", plain_text: "Plan" }] },
		};
		for (const { body } of sent) {
			for (const [name, value] of Object.entries((body?.properties ?? {}) as Body)) {
				const [type = "", given] = Object.entries(value)[0] ?? [];
				properties[name] = { id: "p", type, [type]: givenBack(type, given) };
			}
		}
		return page({ parent: { type: "data_source_id", data_source_id: SOURCE_UUID }, properties })();
	};
const ROW: Record<string, Answer> = {
	[PAGE]: row(),
	[PATCH]: row(),
	[SOURCE]: () => json({ object: "data_source", id: SOURCE_UUID, properties: SCHEMA }),
};
const openRow = (routes: Record<string, Answer> = {}, script: ScriptedToolCall[] = []) =>
	openOtto({ ...ROW, ...routes }, {}, { script });
const updating = (properties: JsonObject) => ({ page: ID, properties });
const SHIP = updating({ Status: "Shipped" });
const shipped = { properties: { Status: { status: { id: "o-Shipped" } } } };

describe("updating a page's properties", () => {
	it("sets a row's once the Second opinion agrees, sending only properties, and lists what they now are", async () => {
		const { call, latest, routesSent, posts, opinions, requests } = await openRow();
		const text = await call(
			updating({
				Name: "Plan B",
				Notes: "Ship *now*.",
				Points: 3.5,
				Done: true,
				Size: "M",
				Status: "Shipped",
				Tags: ["web", "api", "web"],
				Due: { start: "2027-01-31", end: "2027-02-02" },
				Link: "https://example.com/a",
				Mail: "a@example.com",
				Phone: "+54 11 5555",
			}),
			"notion_update_page",
		);
		expect(opinions).toHaveLength(1);
		expect(routesSent()).toEqual([ME, PAGE, SOURCE, PATCH]);
		expect(requests.every(({ redirect }) => redirect === "manual")).toBe(true);
		// Nothing but properties, and each option by its ID.
		expect(posts()[0]?.body).toEqual({
			properties: {
				Name: { title: [{ type: "text", text: { content: "Plan B" } }] },
				Notes: { rich_text: [{ type: "text", text: { content: "Ship *now*." } }] },
				Points: { number: 3.5 },
				Done: { checkbox: true },
				Size: { select: { id: "o-M" } },
				Status: { status: { id: "o-Shipped" } },
				Tags: { multi_select: [{ id: "o-web" }, { id: "o-api" }] },
				Due: { date: { start: "2027-01-31", end: "2027-02-02" } },
				Link: { url: "https://example.com/a" },
				Mail: { email: "a@example.com" },
				Phone: { phone_number: "+54 11 5555" },
			},
		});
		for (const line of [
			`Updated the Notion page "Plan B", as Otto's integration. url: ${PAGE_URL}`,
			'- "Name" (title): "Plan B"',
			'- "Notes" (rich_text): "Ship *now*."',
			'- "Points" (number): 3.5',
			'- "Done" (checkbox): true',
			'- "Size" (select): "M"',
			'- "Status" (status): "Shipped"',
			'- "Tags" (multi_select, the whole set): "web", "api"',
			'- "Due" (date): 2027-01-31 → 2027-02-02',
			'- "Link" (url): "https://example.com/a"',
			'- "Mail" (email): "a@example.com"',
			'- "Phone" (phone_number): "+54 11 5555"',
		]) {
			expect(text).toContain(line);
		}
		const { verdict, outcome } = (await latest()) ?? {};
		expect([verdict?.kind, outcome]).toEqual(["agreed", { kind: "ran", isError: false }]);
	});

	it("empties what null, or an empty list, is given for", async () => {
		const { call, posts } = await openRow();
		const empty = { Notes: null, Points: null, Size: null, Tags: [], Due: null, Link: null, Mail: "", Phone: null };
		const text = await call(updating(empty), "notion_update_page");
		expect(text).toContain('- "Due" (date): (empty)');
		expect(posts()[0]?.body).toEqual({
			properties: {
				Notes: { rich_text: [] },
				Points: { number: null },
				Size: { select: null },
				Tags: { multi_select: [] },
				Due: { date: null },
				Link: { url: null },
				Mail: { email: null },
				Phone: { phone_number: null },
			},
		});
	});

	it("sends a long text in the pieces Notion takes, splitting no character", async () => {
		const { call, posts } = await openRow();
		const long = `${"a".repeat(1_999)}😀${"b".repeat(2_500)}`;
		expect(await call(updating({ Notes: long }), "notion_update_page")).toContain("Updated the Notion page");
		const [name, { rich_text = [] } = {}] = Object.entries((posts()[0]?.body?.properties ?? {}) as Body)[0] ?? [];
		expect(name).toBe("Notes");
		const sizes = (rich_text as Array<{ text: { content: string } }>).map(({ text }) => text.content);
		expect(sizes.map(({ length }) => length)).toEqual([1_999, 2_000, 502]);
		expect(sizes.join("")).toBe(long);
	});

	it("takes a time Notion gives back in another offset for the same one", async () => {
		const due = { start: "2027-01-31T08:00:00.000+00:00", end: null, time_zone: null };
		const { call, routesSent } = await openRow({
			[PATCH]: page({ properties: { Due: { type: "date", date: due } } }),
		});
		expect(await call(updating({ Due: "2027-01-31T09:00+01:00" }), "notion_update_page")).toContain("Updated");
		expect(routesSent()).toEqual([ME, PAGE, SOURCE, PATCH]);
	});

	it("sets the title of a page outside a database, without reading a schema", async () => {
		const titled = (text: string) => page({ properties: { title: { type: "title", title: [{ plain_text: text }] } } });
		const { call, routesSent, posts } = await openOtto({ [PAGE]: titled("Plan"), [PATCH]: titled("Plan B") });
		const text = await call(updating({ title: "Plan B" }), "notion_update_page");
		expect(text).toContain('Updated the Notion page "Plan B"');
		expect(routesSent()).toEqual([ME, PAGE, PATCH]);
		expect(posts()[0]?.body).toEqual({
			properties: { title: { title: [{ type: "text", text: { content: "Plan B" } }] } },
		});
		// Its title goes unchanged too when another property is refused.
		const refused = await call(updating({ title: "Plan C", Status: "Shipped" }), "notion_update_page");
		expect(refused).toMatch(/no_such_property: this page isn't in a database, .*"Status": only its title, "title"/);
		expect(posts()).toHaveLength(1);
	});

	it.each<[string, JsonObject, RegExp]>([
		["a property that isn't there", { Stage: "x" }, /no_such_property: .*"Stage"\. It has: "Name", "Notes"/],
		["one only objects have", { constructor: "x" }, /no_such_property: .*"constructor"/],
		["people", { Owner: "Diego" }, /unsupported_type: the property "Owner" is of type people/],
		["a relation", { Blocks: [] }, /unsupported_type: the property "Blocks"/],
		["files", { Files: null }, /unsupported_type: the property "Files"/],
		["a formula", { Total: 3 }, /unsupported_type: the property "Total"/],
		["a new select option", { Size: "XL" }, /"Size" \(select\) has no option "XL".* It has: "S", "M"\./],
		["an option in another case", { Size: "m" }, /"Size" \(select\) has no option "m"/],
		["a new status", { Status: "Lost" }, /"Status" \(status\) has no option "Lost"/],
		["a new tag among known ones", { Tags: ["api", "new"] }, /"Tags" \(multi_select\) has no option "new"/],
		["options it can't check", { Odd: "S" }, /"Odd" \(select\) has options that couldn't be checked/],
		["no status", { Status: null }, /"Status" \(status\) takes the name/],
		["one tag not in a list", { Tags: "api" }, /"Tags" \(multi_select\) takes a list/],
		["a number in words", { Points: "3" }, /"Points" \(number\) takes a number/],
		["a checkbox in words", { Done: "yes" }, /"Done" \(checkbox\) takes true or false/],
		["a text that is a number", { Notes: 3 }, /"Notes" \(rich_text\) takes a text/],
		["a text too long", { Notes: "a".repeat(200_001) }, /"Notes" \(rich_text\) takes a text of at most 200,000/],
		["an address that is a flag", { Link: true }, /"Link" \(url\) takes a text/],
		["a day that doesn't exist", { Due: "2027-02-30" }, /"Due" \(date\) takes a date/],
		["a time with no offset", { Due: "2027-01-31T09:00:00" }, /"Due" \(date\) takes a date/],
		["a range backwards", { Due: { start: "2027-02-02", end: "2027-02-01" } }, /"Due" \(date\) takes a date/],
		["a day to a time", { Due: { start: "2027-02-02", end: "2027-02-03T09:00Z" } }, /"Due" \(date\) takes a date/],
		["nothing to change", {}, /bad_update: /],
	])("refuses %s by name, and writes nothing, not even the rest", async (_name, wrong, why) => {
		const { call, latest, posts } = await openRow();
		const rest: JsonObject = Object.keys(wrong).length === 0 ? {} : { Name: "Plan B" };
		const text = await call(updating({ ...rest, ...wrong }), "notion_update_page");
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(posts()).toEqual([]);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(why) });
	});

	it.each<[string, Record<string, Answer>, RegExp]>([
		["a page not shared", { [PAGE]: () => json({}, 404) }, /not_shared: this page isn't shared/],
		["a page in the trash", { [PAGE]: page({ in_trash: true }) }, /in_trash: /],
		["a database not shared", { [SOURCE]: () => json({}, 404) }, /not_shared: this data source isn't shared/],
		["a schema of another shape", { [SOURCE]: () => json({ id: SOURCE_UUID }) }, /unexpected_shape/],
		["a person's token", { [ME]: me("user") }, /refused_connection: /],
	])("refuses %s, and writes nothing", async (_name, routes, why) => {
		const { call, latest, posts } = await openRow(routes);
		expect(await call(SHIP, "notion_update_page")).toMatch(why);
		expect(posts()).toEqual([]);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(why) });
	});

	it("sends nothing when the Second opinion disagrees, and updates once on the owner's go-ahead", async () => {
		const { otto, call, latest, requests, posts } = await openRow();
		const args = updating({ Notes: "[disagree]" });
		expect(await call(args, "notion_update_page")).toContain("Let Otto run notion_update_page with ");
		expect(requests).toEqual([]);
		const [item] = await otto.needsYou();
		await otto.answer(item?.id ?? "", "1");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		expect(await call(args, "notion_update_page")).toContain("Updated the Notion page");
		expect(await latest()).toMatchObject({ verdict: { kind: "owner_approved" }, outcome: { kind: "ran" } });
		expect(await call(args, "notion_update_page")).toContain("That let it through once, and it was used.");
		expect(posts()).toHaveLength(1);
	});

	it.each([
		[400, /notion_error: .*HTTP 400/],
		[403, /forbidden: Notion refused the write .*lacks the Update content capability/],
		[409, /notion_error: .*HTTP 409/],
		[429, /rate_limited: /],
	])("on a %i says nothing was written, and neither looks nor sends it again", async (status, why) => {
		const { call, latest, routesSent } = await openRow({ [PATCH]: () => json({}, status) });
		const text = await call(SHIP, "notion_update_page");
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(routesSent()).toEqual([ME, PAGE, SOURCE, PATCH]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	const ambiguous: Array<[string, Answer, RegExp]> = [
		["no answer in time", hang, /Notion didn't answer in time/],
		["a failed connection", () => Promise.reject(new Error("reset")), /the connection to Notion failed/],
		["a 502", () => json({}, 502), /HTTP 502/],
		["a 200 of another shape", () => json({ ok: true }), /expected shape/],
		["a 200 without the change", row(0), /expected shape/],
	];

	it.each(ambiguous)("on %s, reads the page back once and finds the change", async (_name, answer) => {
		const { call, latest, routesSent, posts } = await openRow({ [PATCH]: answer });
		const text = await call(SHIP, "notion_update_page");
		expect(text).toContain("Updated the Notion page");
		expect(text).toContain('- "Status" (status): "Shipped"');
		expect(routesSent()).toEqual([ME, PAGE, SOURCE, PATCH, PAGE]);
		expect(posts()[0]?.body).toEqual(shipped);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each(ambiguous)("on %s, says the outcome is unknown when it isn't there", async (_name, answer, why) => {
		const { call, latest, routesSent } = await openRow({ [PATCH]: answer, [PAGE]: row(0) });
		const text = await call(SHIP, "notion_update_page");
		expect(text).toMatch(/failed: unknown: /);
		expect(text).toMatch(why);
		expect(text).toContain(`Check ${PAGE_URL}.`);
		expect(text).not.toContain("Updated the");
		expect(routesSent()).toEqual([ME, PAGE, SOURCE, PATCH, PAGE]);
		expect((await latest())?.outcome).toEqual({ kind: "unknown", reason: expect.stringMatching(why) });
	});

	it.each<[string, JsonObject, object]>([
		["only some of it", { Status: "Shipped", Done: true }, { Status: { type: "status", status: { id: "o-Shipped" } } }],
		[
			"the same words in bold",
			{ Name: "Plan" },
			{ Name: { type: "title", title: [{ plain_text: "Plan", annotations: { bold: true } }] } },
		],
		[
			"a text without its new indent",
			{ Notes: "  Ship now" },
			{ Notes: { type: "rich_text", rich_text: [{ plain_text: "Ship now" }] } },
		],
		[
			"a title without its new last space",
			{ Name: "Plan " },
			{ Name: { type: "title", title: [{ plain_text: "Plan" }] } },
		],
		[
			"more tags",
			{ Tags: ["api"] },
			{ Tags: { type: "multi_select", multi_select: [{ id: "o-api" }, { id: "o-web" }] } },
		],
		[
			"a longer range",
			{ Due: "2027-01-31" },
			{ Due: { type: "date", date: { start: "2027-01-31", end: "2027-02-01" } } },
		],
	])("doesn't take a page with %s for the changed one", async (_name, properties, there) => {
		const parent = { type: "data_source_id", data_source_id: SOURCE_UUID };
		const { call, latest } = await openRow({
			[PATCH]: () => json({}, 502),
			[PAGE]: page({ parent, properties: there }),
		});
		expect(await call(updating(properties), "notion_update_page")).toContain("unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
	});

	it("doesn't send a property of unknown outcome again in the same run, whatever goes with it", async () => {
		const tool = "notion_update_page";
		const again = { page: PAGE_URL, properties: { Done: true, Status: "Shipped" } };
		const other = updating({ Done: true });
		const { otto, say, call, posts } = await openRow({ [PATCH]: () => json({}, 502), [PAGE]: row(0) }, [
			{
				line: /^insist$/,
				tool,
				args: SHIP,
				next: [
					{ tool, args: again },
					{ tool, args: other },
				],
			},
		]);
		await say("insist");
		expect(posts().map(({ body }) => body)).toEqual([shipped, { properties: { Done: { checkbox: true } } }]);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome);
		expect(outcomes.map(({ kind }) => kind)).toEqual(["unknown", "refused", "unknown"]);
		expect(outcomes[1]).toMatchObject({ reason: expect.stringMatching(/already_sent: .*"Status"/) });
		// The owner may ask for it again.
		await call(SHIP, tool);
		expect(posts()).toHaveLength(3);
	});

	it("doesn't send a change again in the same run once a look found it", async () => {
		const tool = "notion_update_page";
		const { otto, say, call, posts } = await openRow({ [PATCH]: () => json({}, 502) }, [
			{ line: /^insist$/, tool, args: SHIP, next: [{ tool, args: SHIP }] },
		]);
		await say("insist");
		expect(posts().map(({ body }) => body)).toEqual([shipped]);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome);
		expect(outcomes).toEqual([
			{ kind: "refused", reason: expect.stringMatching(/already_sent: .*"Status".* found it on the page/) },
			{ kind: "ran", isError: false },
		]);
		// The owner may ask for it again.
		await call(SHIP, tool);
		expect(posts()).toHaveLength(2);
	});

	it("keeps the token out of the request, the reply and what is stored", async () => {
		const { call, posts, stored } = await openRow();
		const text = await call(updating({ Notes: "Key {token}", "{token}": 1 }), "notion_update_page");
		expect(text).toContain('no property "[redacted]"');
		const fine = await call(updating({ Notes: "Key {token}" }), "notion_update_page");
		expect(fine).toContain('"Notes" (rich_text): "Key [redacted]"');
		expect(posts()).toHaveLength(1);
		for (const kept of [text, fine, JSON.stringify(posts()), await stored()])
			expect(kept).not.toContain("secretSECRET");
	});
});

const CONTENT = `GET /v1/pages/${UUID}/markdown`;
const EDIT = `PATCH /v1/pages/${UUID}/markdown`;
const PLAN = "# Plan\n\nShip on Monday.\n\n## Next steps\n\n- [ ] Draft agenda\n- [ ] Call Ana";
const content = (markdown: string, over: object = {}) =>
	json({ object: "page_markdown", id: UUID, markdown, truncated: false, unknown_block_ids: [], ...over });
const refusal = (message: string) => json({ object: "error", status: 400, code: "validation_error", message }, 400);
const edited = (requests: readonly Request[]) => requests.some(({ method }) => method === "PATCH");
const openPage = (routes: Record<string, Answer> = {}, script: ScriptedToolCall[] = []) =>
	openOtto({ [CONTENT]: () => content(PLAN), ...routes }, {}, { script });
const TOOL = "notion_edit_content";
const NOTE = { page: ID, insert: { content: "## Notes\n\nAll good.", at: "end" } };
const NOTED = `${PLAN}\n\n## Notes\n\nAll good.`;
const FIX = { page: ID, edits: [{ old: "Monday", new: "Friday" }] };
const FIXED = PLAN.replace("Monday", "Friday");

describe("editing a page's content", () => {
	it.each<[string, JsonObject, object, string]>([
		["the end", { at: "end" }, { type: "end" }, "Where: at the end of it."],
		["the start", { at: "start" }, { type: "start" }, "Where: at the start of it."],
		[
			"after a text",
			{ at: "after", anchor: "## Next steps" },
			{ type: "after_content", anchor: "## Next steps" },
			'Where: after "## Next steps".',
		],
		[
			"before a text",
			{ at: "before", anchor: "## Next steps" },
			{ type: "before_content", anchor: "## Next steps" },
			'Where: before "## Next steps".',
		],
	])("inserts at %s once the Second opinion agrees, and says so", async (_name, where, position, said) => {
		const { call, latest, routesSent, posts, opinions, requests } = await openPage({ [EDIT]: () => content(NOTED) });
		const text = await call({ page: ID, insert: { content: "All good.", ...where } }, TOOL);
		expect(text).toContain(`Inserted the Markdown in the Notion page "Plan", as Otto's integration. url: ${PAGE_URL}`);
		expect(text).toContain(said);
		expect(opinions).toHaveLength(1);
		expect(routesSent()).toEqual([ME, PAGE, CONTENT, EDIT]);
		expect(requests.every(({ redirect }) => redirect === "manual")).toBe(true);
		expect(posts()[0]?.body).toEqual({ type: "insert_content", insert_content: { content: "All good.", position } });
		const { verdict, outcome } = (await latest()) ?? {};
		expect([verdict?.kind, outcome]).toEqual(["agreed", { kind: "ran", isError: false }]);
	});

	it("replaces texts, sending only the edits", async () => {
		const { call, posts } = await openPage({ [EDIT]: () => content(FIXED) });
		const edits = [...FIX.edits, { old: "Call Ana", new: "" }];
		const text = await call({ page: ID, edits }, TOOL);
		expect(text).toContain('Edited the content of the Notion page "Plan"');
		expect(text).toContain("Edits done: 2 of 2.");
		expect(posts()[0]?.body).toEqual({
			type: "update_content",
			update_content: {
				content_updates: [
					{ old_str: "Monday", new_str: "Friday" },
					{ old_str: "Call Ana", new_str: "" },
				],
			},
		});
	});

	it("reports an edit that matched nothing as not done, by its text", async () => {
		const warnings = [{ code: "no_match", message: 'No match for "Tuesday".' }];
		const { call, latest } = await openPage({ [EDIT]: () => content(FIXED, { warnings }) });
		const text = await call({ page: ID, edits: [...FIX.edits, { old: "Tuesday", new: "Friday" }] }, TOOL);
		expect(text).toContain("Edits done: 1 of 2. Not done, as Notion found no such text: 1.");
		expect(text).toContain('- not done: "Tuesday"');
		expect(text).toContain('- no_match: "No match for \\"Tuesday\\"."');
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each<[string, string, string | undefined]>([
		["names the one Notion does, though the page had it when read", 'No match for "Monday".', "Monday"],
		["names none when Notion doesn't say", "An old_str matched nothing.", undefined],
		["names none when Notion quotes both", 'No match for "Monday" near "Tuesday".', undefined],
	])("of two edits with one missed, %s", async (_name, message, missed) => {
		const now = PLAN.replace("Monday", "Wednesday");
		const { call } = await openPage({ [EDIT]: () => content(now, { warnings: [{ code: "no_match", message }] }) });
		const text = await call({ page: ID, edits: [...FIX.edits, { old: "Tuesday", new: "Wednesday" }] }, TOOL);
		expect(text).toContain("Edits done: 1 of 2. Not done, as Notion found no such text: 1.");
		expect(text.match(/- not done: .*/g)).toEqual(missed === undefined ? null : [`- not done: "${missed}"`]);
	});

	it.each<[string, object[], string]>([
		["with no edit matched", [{ code: "no_match", message: "None." }], FIXED],
		["with the page as it was", [{ code: "indentation_mismatch", message: "Tabs." }], PLAN],
	])("says nothing was done on a 200 %s", async (_name, warnings, markdown) => {
		const { call, latest, posts } = await openPage({ [EDIT]: () => content(markdown, { warnings }) });
		const text = await call(FIX, TOOL);
		expect(text).toMatch(/not_done: .*Nothing was written in Notion\./s);
		expect(text).not.toContain("Edited the content");
		expect(posts()).toHaveLength(1);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	it("tells what Notion changed or left out, and an edit it may not have made in full", async () => {
		const tag = [{ code: "unsupported_tag", message: "Ignored <x>." }];
		const inserting = await openPage({ [EDIT]: () => content(NOTED, { warnings: tag }) });
		const inserted = await inserting.call(NOTE, TOOL);
		expect(inserted).toContain("Notion changed or left out part of it");
		expect(inserted).toContain('- unsupported_tag: "Ignored <x>."');
		const dropped = [{ code: "indentation_mismatch", message: "Dropped a line." }];
		const fixing = await openPage({ [EDIT]: () => content(FIXED, { warnings: dropped }) });
		const text = await fixing.call(FIX, TOOL);
		expect(text).toContain("Edits done: at most 1 of 1.");
		expect(text).toContain("wasn't done, or not in full");
	});

	it.each<[string, JsonObject, RegExp]>([
		["neither edit", {}, /bad_edit: give either insert or edits/],
		["both", { ...NOTE, ...FIX }, /bad_edit: give either insert or edits/],
		["blank content", { insert: { content: " \n", at: "end" } }, /bad_edit: there is nothing to insert/],
		["no anchor", { insert: { content: "x", at: "after" } }, /bad_edit: to insert after a text/],
		["an anchor it doesn't take", { insert: { content: "x", at: "end", anchor: "y" } }, /bad_edit: .*no anchor/],
		["a blank text to find", { edits: [{ old: " ", new: "x" }] }, /bad_edit: an edit needs a text/],
		["the same text", { edits: [{ old: "x", new: "x" }] }, /bad_edit: .*are the same/],
		["a new page", { insert: { content: "<page>New</page>", at: "end" } }, /unsupported_tag: /],
		[
			"a page from elsewhere",
			{ edits: [{ old: "Monday", new: '<page url="https://www.notion.so/x">X</page>' }] },
			/unsupported_tag: /,
		],
		[
			"a database",
			{ insert: { content: 'Hi\n<database inline="true">D</database>', at: "start" } },
			/unsupported_tag: /,
		],
		[
			"another page's block",
			{ insert: { content: '<synced-block-reference url="u">All</synced-block-reference>', at: "end" } },
			/unsupported_tag: /,
		],
		["the whole page in one edit", { edits: [{ old: PLAN, new: "Gone" }] }, /whole_page: /],
		["the whole page, quoting it", { edits: [{ old: PLAN, new: `# New\n\n\`\`\`\n${PLAN}\n\`\`\`` }] }, /whole_page: /],
		["all but the page's first mark", { edits: [{ old: PLAN.slice(2), new: "Gone" }] }, /whole_page: /],
		[
			"the whole page, by an edit of an edit",
			{
				edits: [
					{ old: "Monday", new: "Friday" },
					{ old: PLAN.replace("Monday", "Friday"), new: "Gone" },
				],
			},
			/whole_page: /,
		],
		[
			"the whole page in two edits",
			{
				edits: [
					{ old: PLAN.slice(0, 20), new: "" },
					{ old: PLAN.slice(20), new: "Gone" },
				],
			},
			/whole_page: /,
		],
	])("refuses %s, and writes nothing", async (_name, args, why) => {
		const { call, latest, posts } = await openPage({ [EDIT]: () => content(FIXED) });
		const text = await call({ page: ID, ...args }, TOOL);
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(posts()).toEqual([]);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(why) });
	});

	it.each<[string, JsonObject]>([
		["new content for the whole page", { page: ID, replace: "Gone" }],
		["leave to delete child pages", { ...FIX, allow_deleting_content: true }],
		["to run later", { ...FIX, allow_async: true }],
		["no edits", { page: ID, edits: [] }],
		["too many edits", { page: ID, edits: Array.from({ length: 21 }, (_, n) => ({ old: `${n}`, new: "x" })) }],
	])("takes no call with %s", async (_name, args) => {
		const { call, latest, requests, opinions } = await openPage({ [EDIT]: () => content(FIXED) });
		expect(await call(args, TOOL)).toContain("notion_edit_content failed");
		expect([requests, opinions]).toEqual([[], []]);
		expect((await latest())?.verdict.kind).toBe("invalid");
	});

	it("keeps a child page's tag in an edit around it", async () => {
		const child = '<page url="https://www.notion.so/x">X</page>';
		const args = { page: ID, edits: [{ old: `See ${child}`, new: `See also ${child}` }] };
		const around = await openPage({
			[CONTENT]: () => content(`Hi.\n\nSee ${child}`),
			[EDIT]: () => content(`Hi.\n\nSee also ${child}`),
		});
		expect(await around.call(args, TOOL)).toContain("Edits done: 1 of 1.");
	});

	it.each<[string, string, string, boolean]>([
		["a block of an emoji", "Draft\n\n✅", "Draft", true],
		["a divider", "Draft\n\n---", "Draft", true],
		["an emoji in the same block", "✅ Draft", "Draft", true],
		["only the edited block's marks", "## **Draft**", "Draft", false],
		["only the fences of the edited code", "```ts\ndraft()\n```", "draft()", false],
		["only the rule of the edited table", "| Draft |\n| --- |", "Draft", false],
	])("for an edit that leaves %s, tells whether the page is replaced", async (_name, before, old, sent) => {
		const after = before.replace(old, "Ready");
		const { call, posts } = await openPage({ [CONTENT]: () => content(before), [EDIT]: () => content(after) });
		const text = await call({ page: ID, edits: [{ old, new: "Ready" }] }, TOOL);
		expect(text).toContain(sent ? "Edits done: 1 of 1." : "whole_page: ");
		expect(posts()).toHaveLength(sent ? 1 : 0);
	});

	it.each<[string, Record<string, Answer>, RegExp]>([
		["a page not shared", { [PAGE]: () => json({}, 404) }, /not_shared: this page isn't shared/],
		["a page in the trash", { [PAGE]: page({ in_trash: true }) }, /in_trash: /],
		["a person's token", { [ME]: me("user") }, /refused_connection: /],
		["a page whose content can't be read", { [CONTENT]: () => json({}, 503) }, /notion_unavailable: /],
		["content of another shape", { [CONTENT]: () => json({ markdown: 1 }) }, /unexpected_shape/],
	])("refuses %s, and writes nothing", async (_name, routes, why) => {
		const { call, latest, posts } = await openPage({ [EDIT]: () => content(FIXED), ...routes });
		expect(await call(FIX, TOOL)).toMatch(why);
		expect(posts()).toEqual([]);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(why) });
	});

	it("sends nothing when the Second opinion disagrees, and edits once on the owner's go-ahead", async () => {
		const { otto, call, latest, requests, posts } = await openPage({ [EDIT]: () => content(FIXED) });
		const args = { page: ID, edits: [{ old: "Monday", new: "[disagree]" }] };
		expect(await call(args, TOOL)).toContain("Let Otto run notion_edit_content with ");
		expect(requests).toEqual([]);
		const [item] = await otto.needsYou();
		await otto.answer(item?.id ?? "", "1");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		expect(await call(args, TOOL)).toContain("Edited the content");
		expect(await latest()).toMatchObject({ verdict: { kind: "owner_approved" }, outcome: { kind: "ran" } });
		expect(await call(args, TOOL)).toContain("That let it through once, and it was used.");
		expect(posts()).toHaveLength(1);
	});

	it.each<[string, () => Response, RegExp]>([
		["an anchor not found", () => refusal('No match for "## Nope".'), /HTTP 400\).*"No match for \\"## Nope\\"\."/],
		["a child page", () => refusal("This would delete: Roadmap"), /HTTP 400\).*"This would delete: Roadmap"/],
		["a 400 with no reason", () => json({}, 400), /notion_error: .*HTTP 400/],
		["a 400 that isn't JSON", () => new Response("<html>", { status: 400 }), /notion_error: .*HTTP 400/],
		["a 403", () => json({}, 403), /forbidden: Notion refused the write .*lacks the Update content capability/],
		["a 409", () => json({}, 409), /notion_error: .*HTTP 409/],
		["a 429", () => json({}, 429), /rate_limited: /],
	])("on %s says why and that nothing was written, and doesn't look or send again", async (_name, answer, why) => {
		const { call, latest, routesSent } = await openPage({ [EDIT]: answer });
		const text = await call(FIX, TOOL);
		expect(text).toMatch(why);
		expect(text).toContain("Nothing was written in Notion.");
		expect(routesSent()).toEqual([ME, PAGE, CONTENT, EDIT]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	const ambiguous: Array<[string, Answer, RegExp]> = [
		["no answer in time", hang, /Notion didn't answer in time/],
		["a failed connection", () => Promise.reject(new Error("reset")), /the connection to Notion failed/],
		["a 502", () => json({}, 502), /HTTP 502/],
		["a 202", () => json({ object: "async_task" }, 202), /HTTP 202/],
		["a 200 of another shape", () => json({ ok: true }), /expected shape/],
		["a 200 of another page", () => content(FIXED, { id: BOT }), /expected shape/],
		["a 200 with the page as it was", () => content(PLAN), /expected shape/],
	];

	it.each(ambiguous)("on %s, looks once and finds the edit", async (_name, answer) => {
		const { call, latest, routesSent } = await openPage({
			[EDIT]: answer,
			[CONTENT]: (requests) => content(edited(requests) ? FIXED : PLAN),
		});
		expect(await call(FIX, TOOL)).toContain("Edits done: 1 of 1.");
		expect(routesSent()).toEqual([ME, PAGE, CONTENT, EDIT, CONTENT]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each(ambiguous)("on %s, says the outcome is unknown when it isn't there", async (_name, answer, why) => {
		const { call, latest, routesSent } = await openPage({ [EDIT]: answer });
		const text = await call(FIX, TOOL);
		expect(text).toMatch(/failed: unknown: /);
		expect(text).toMatch(why);
		expect(text).toContain(`Check ${PAGE_URL}.`);
		expect(text).not.toContain("Edited the content");
		expect(routesSent()).toEqual([ME, PAGE, CONTENT, EDIT, CONTENT]);
		expect((await latest())?.outcome).toEqual({ kind: "unknown", reason: expect.stringMatching(why) });
	});

	const X = "- [ ] New";
	it.each<[string, JsonObject, string, boolean]>([
		["the end", { at: "end" }, `${PLAN}\n${X}`, true],
		["the start", { at: "start" }, `${X}\n\n${PLAN}`, true],
		["after its anchor", { at: "after", anchor: "- [ ] Draft" }, PLAN.replace("agenda", `agenda\n${X}`), true],
		["after the last block", { at: "after", anchor: "- [ ] Call" }, `${PLAN}\n${X}`, true],
		["before its anchor", { at: "before", anchor: "- [ ] Call" }, PLAN.replace("- [ ] Call", `${X}\n- [ ] Call`), true],
		["before the first block", { at: "before", anchor: "# Plan" }, `${X}\n\n${PLAN}`, true],
		["another place", { at: "start" }, `${PLAN}\n${X}`, false],
		["a page changed elsewhere too", { at: "end" }, `${FIXED}\n${X}`, false],
		["a page with it twice", { at: "end" }, `${PLAN}\n${X}\n${X}`, false],
		["a page with it written another way", { at: "end" }, `${PLAN}\n- [ ] **New**`, false],
		["an anchor there twice", { at: "after", anchor: "- [ ]" }, PLAN.replace("agenda", `agenda\n${X}`), false],
	])("after a 502, a look that shows an insert at %s", async (_name, where, after, found) => {
		const { call, posts } = await openPage({
			[EDIT]: () => json({}, 502),
			[CONTENT]: (requests) => content(edited(requests) ? after : PLAN),
		});
		const text = await call({ page: ID, insert: { content: X, ...where } }, TOOL);
		expect(text).toContain(found ? "Inserted the Markdown" : "unknown: ");
		expect(posts()).toHaveLength(1);
	});

	const CODE = "# Run\n\n```\na\nb\n```\n\nDone.";
	it.each<[string, JsonObject, string, string, boolean]>([
		["code as sent", { edits: [{ old: "a\n", new: "a\nnew\n\n" }] }, CODE, CODE.replace("a\n", "a\nnew\n\n"), true],
		[
			"code less a blank line",
			{ edits: [{ old: "a\n", new: "a\nnew\n\n" }] },
			CODE,
			CODE.replace("a\n", "a\nnew\n"),
			false,
		],
		[
			"code less its last spaces",
			{ edits: [{ old: "b\n", new: "b  \nc\n" }] },
			CODE,
			CODE.replace("b\n", "b\nc\n"),
			false,
		],
		["one paragraph for two", { edits: [{ old: "Done.", new: "Done.\n\nYes." }] }, CODE, `${CODE}\nYes.`, false],
		[
			"inserted code as sent",
			{ insert: { content: "```\nx\n\ny\n```", at: "end" } },
			"Hi.",
			"Hi.\n\n```\nx\n\ny\n```\n",
			true,
		],
		[
			"inserted code less a blank line",
			{ insert: { content: "```\nx\n\ny\n```", at: "end" } },
			"Hi.",
			"Hi.\n\n```\nx\ny\n```",
			false,
		],
		["an insert run into a paragraph", { insert: { content: "Yes.", at: "end" } }, "Hi.", "Hi.\nYes.", false],
		[
			"an insert after a paragraph",
			{ insert: { content: "Yes.", at: "after", anchor: "Hi." } },
			"Hi.\n\nBye.",
			"Hi.\n\nYes.\n\nBye.",
			true,
		],
		["a numbered item", { insert: { content: "2. b", at: "end" } }, "1. a", "1. a\n2. b", true],
		[
			"an insert between a block and its child",
			{ insert: { content: "- New", at: "after", anchor: "- Parent" } },
			"- Parent\n\t- Child\n- Next",
			"- Parent\n- New\n\t- Child\n- Next",
			false,
		],
		[
			"an insert between a block and its child, set apart by a blank line",
			{ insert: { content: "- New", at: "after", anchor: "- Parent" } },
			"- Parent\n\n  Child\n- Next",
			"- Parent\n- New\n\n  Child\n- Next",
			false,
		],
		[
			"an insert at the top before a child",
			{ insert: { content: "- New", at: "before", anchor: "- Child" } },
			"- Parent\n\t- Child",
			"- Parent\n- New\n\t- Child",
			false,
		],
		[
			"an insert that became a child",
			{ insert: { content: "\t- New", at: "after", anchor: "- Parent" } },
			"- Parent\n- Next",
			"- Parent\n\t- New\n- Next",
			false,
		],
		[
			"an insert inside a paragraph",
			{ insert: { content: "- New", at: "after", anchor: "One" } },
			"One\ntwo",
			"One\n- New\n\ntwo",
			false,
		],
		[
			"an insert inside a tag",
			{ insert: { content: "New", at: "after", anchor: "Title" } },
			"<callout>\nTitle\n\nChild\n</callout>",
			"<callout>\nTitle\n\nNew\n\nChild\n</callout>",
			false,
		],
		[
			"an insert after a block with no child, by one that has",
			{ insert: { content: "- New", at: "after", anchor: "- Next" } },
			"- Parent\n\t- Child\n- Next\n- Last",
			"- Parent\n\t- Child\n- Next\n- New\n- Last",
			true,
		],
		[
			"an insert by another block that has the anchor's words",
			{ insert: { content: "- New", at: "after", anchor: "\nAna" } },
			"Call Ana\n\nAna\n\nBye.",
			"Call Ana\n\n- New\n\nAna\n\nBye.",
			false,
		],
		["an insert in an empty page", { insert: { content: "Yes.", at: "end" } }, "", "Yes.", true],
	])("after a 502, a look that shows %s", async (_name, args, before, after, found) => {
		const { call } = await openPage({
			[EDIT]: () => json({}, 502),
			[CONTENT]: (requests) => content(edited(requests) ? after : before),
		});
		const text = await call({ page: ID, ...args }, TOOL);
		expect(text).toMatch(found ? /Edits done: 1 of 1|Inserted the Markdown/ : /unknown: /);
	});

	it("doesn't confirm by a look what a page too long to read whole shows", async () => {
		const { call } = await openPage({
			[EDIT]: () => json({}, 502),
			[CONTENT]: (requests) => content(edited(requests) ? FIXED : PLAN, { truncated: true }),
		});
		expect(await call(FIX, TOOL)).toContain("unknown: ");
	});

	it("sends no other edit of a page in the run that left one of unknown outcome, and may in a later one", async () => {
		const again = { page: PAGE_URL, insert: { content: "## Notes", at: "start" } };
		const { otto, say, call, posts } = await openPage({ [EDIT]: () => json({}, 502) }, [
			{
				line: /^insist$/,
				tool: TOOL,
				args: NOTE,
				next: [
					{ tool: TOOL, args: NOTE },
					{ tool: TOOL, args: again },
				],
			},
		]);
		expect(await say("insist")).toMatch(/already_sent: .*its outcome is unknown/);
		expect(posts()).toHaveLength(1);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome.kind);
		expect(outcomes).toEqual(["refused", "refused", "unknown"]);
		await call(NOTE, TOOL);
		expect(posts()).toHaveLength(2);
	});

	it("sends no other edit of a page in the run where only a look found one, however put, and may in a later one", async () => {
		const grow = { page: ID, edits: [{ old: "Call Ana", new: "Call Ana and Bo" }] };
		const reworded = { page: ID, edits: [{ old: "Ana", new: "Ana and Bo" }] };
		const inserted = { page: ID, insert: { content: "and Bo", at: "after", anchor: "- [ ] Call Ana" } };
		const { otto, say, call, posts } = await openPage(
			{
				[CONTENT]: (requests) => content(edited(requests) ? PLAN.replace("Ana", "Ana and Bo") : PLAN),
				[EDIT]: (requests) =>
					requests.filter(({ method }) => method === "PATCH").length === 1 ? json({}, 502) : content(FIXED),
			},
			[
				{
					line: /^insist$/,
					tool: TOOL,
					args: grow,
					next: [grow, reworded, inserted].map((args) => ({ tool: TOOL, args })),
				},
			],
		);
		expect(await say("insist")).toMatch(/already_sent: .*found the edit on the page/);
		expect(posts()).toHaveLength(1);
		const outcomes = (await otto.auditRecords({ limit: 5 })).map(({ outcome }) => outcome.kind);
		expect(outcomes).toEqual(["refused", "refused", "refused", "ran"]);
		expect(await call(FIX, TOOL)).toContain("Edits done: 1 of 1.");
		expect(posts()).toHaveLength(2);
	});

	it("doesn't take one sent in an earlier run, which lands late, for the same one sent now", async () => {
		const { call, posts, latest } = await openPage({
			[EDIT]: () => json({}, 502),
			[CONTENT]: () => content(posts().length > 1 ? NOTED : PLAN),
		});
		await call(NOTE, TOOL);
		expect(await call(NOTE, TOOL)).toContain("failed: unknown: ");
		expect((await latest())?.outcome.kind).toBe("unknown");
		expect(posts()).toHaveLength(2);
	});

	it("keeps the token out of the request, the reply and what is stored", async () => {
		const { call, posts, stored } = await openPage({ [EDIT]: () => refusal(`Key ${TOKEN}`) });
		const text = await call({ page: ID, insert: { content: "Key {token}", at: "end" } }, TOOL);
		expect(text).toContain('"Key [redacted]"');
		expect(JSON.stringify(posts())).toContain("Key [redacted]");
		for (const kept of [text, JSON.stringify(posts()), await stored()]) expect(kept).not.toContain("secretSECRET");
	});
});

it("without a token, has the Notion read tools and no write tool", async () => {
	const tools = async (settings: object) => {
		const { call, say, seen, requests } = await openOtto({}, settings);
		const read = await call({ page: ID }, "notion_page");
		await say("hello");
		return { read, requests, tools: JSON.stringify(seen.at(-1)) };
	};
	const without = await tools({ token: "" });
	expect(without.read).toContain("no_credential: ");
	expect(without.requests).toEqual([]);
	expect(without.tools).toContain('"notion_page"');
	const has = (await tools({})).tools;
	for (const tool of ['"notion_comment"', '"notion_update_page"']) {
		expect(without.tools).not.toContain(tool);
		expect(has).toContain(tool);
	}
});

it("keeps the token out of the request, the reply, the Second opinion and what is stored", async () => {
	const { otto, say, call, posts, opinions, stored } = await openOtto({
		[POST]: posted,
		[PAGE]: page({ properties: { Name: { type: "title", title: [{ plain_text: `Plan ${TOKEN}` }] } } }),
	});
	const replies = [
		await call({ ...DONE, comment: "Key {token}" }),
		await call({ ...DONE, comment: "[disagree] {token}" }),
		await say(`my token is ${TOKEN}`),
	];
	expect(posts().map(({ body }) => body?.markdown)).toEqual(["Key [redacted]"]);
	expect(opinions).toHaveLength(2);
	expect(await otto.needsYou()).toHaveLength(1);
	const kept = await stored();
	expect(kept).toContain("Key [redacted]");
	for (const text of [...replies, JSON.stringify(opinions), kept]) expect(text).not.toContain("secretSECRET");
});

it("keeps the token in a judgment event out of what is stored and the Second opinion", async () => {
	const { otto, opinions, posts, stored } = await openOtto(
		{ [POST]: posted },
		{},
		{ script: [{ line: /^A judgment event/, tool: "notion_comment", args: DONE }] },
	);
	const event: JudgmentEvent = {
		revision: 1,
		ticket: "geut-otto-9-0badc0de",
		kind: "question",
		identity: "1".padStart(64, "0"),
		data: {
			ticket: {
				key: "geut-otto-9-0badc0de",
				displayRef: "geut/otto#9",
				title: `Rotate ${TOKEN}`,
				stage: "work",
				status: "waiting_for_user",
				statusReason: `Is ${TOKEN} the key?`,
				needsUser: true,
				progress: { done: 1, total: 3, current: "02/03" },
				updatedAt: "2026-12-13T09:30:00.000Z",
			},
			attention: [{ kind: "agent_question", status: "open", question: `Is ${TOKEN} the key?` }],
			runs: [],
			moreRuns: false,
			newerRuns: false,
		},
		readAt: Date.now(),
	};
	await otto.judge(event);
	await vi.waitFor(() => expect(posts()).toHaveLength(1));
	await vi.waitFor(() => expect(otto.wake().active).toBe(false));
	expect(opinions).toHaveLength(1);
	const kept = await stored();
	for (const text of [JSON.stringify(opinions), kept]) {
		expect(text).toContain("[redacted] the key?");
		expect(text).not.toContain("secretSECRET");
	}
});

it("keeps a credential that was stored before Otto knew it out of the Second opinion", async () => {
	const late = "late-secretSECRET-credential";
	let known = false;
	const { say, opinions, posts } = await openOtto(
		{ [POST]: posted },
		{},
		{
			github: { ...NO_GITHUB, scrub: (text) => (known ? text.replaceAll(late, "[redacted]") : text) },
			script: [
				{
					line: /^note /,
					tool: "notion_comment",
					// By then the line is stored.
					args: () => {
						known = true;
						return DONE;
					},
				},
			],
		},
	);
	await say(`note ${late}`);
	expect(posts()).toHaveLength(1);
	expect(JSON.stringify(opinions)).toContain("note [redacted]");
	expect(JSON.stringify(opinions)).not.toContain("secretSECRET");
});

it("keeps the token in a Factory view out of /factory's reply and what is stored", async () => {
	const { otto, say, written } = await openOtto();
	const ticket = {
		key: "geut-otto-9-0badc0de",
		displayRef: "geut/otto#9",
		title: `Rotate ${TOKEN}`,
		stage: "work",
		status: "waiting_for_user",
		statusReason: `Is ${TOKEN} the key?`,
		needsUser: true,
		progress: { done: 1, total: 3, current: "02/03" },
		updatedAt: "2026-12-13T09:30:00.000Z",
		waiting: { kind: "question" as const, identity: "1".padStart(64, "0"), question: `Is ${TOKEN} the key?` },
	};
	await otto.refreshView({ readAt: Date.now(), tickets: [ticket], agents: [] });
	const reply = await say("/factory");
	for (const text of [reply, written.join("\n")]) {
		expect(text).toContain("Rotate [redacted]");
		expect(text).not.toContain("secretSECRET");
	}
});

/** A ticket waiting for the owner, as the bridge answers it, with `text` in its title and its question. */
const WAITING = "geut-otto-9-0badc0de";
const waiting = (text: string) => ({
	ok: true as const,
	data: {
		ticket: {
			key: WAITING,
			displayRef: "geut/otto#9",
			title: `Rotate ${text}`,
			stage: "work",
			status: "waiting_for_user",
			statusReason: "The agent asked a question.",
			needsUser: true,
			progress: { done: 1, total: 3, current: "02/03" },
			updatedAt: "2026-12-13T09:30:00.000Z",
		},
		attention: [{ kind: "agent_question", status: "open", question: `Is ${text} the key?` }],
		runs: [],
		moreRuns: false,
		newerRuns: false,
	},
});
const ASK_WHY: ScriptedToolCall = { line: /^why is it waiting/, tool: "factory_ticket", args: { ticket: WAITING } };

it("keeps the token in a live factory read out of the tool's result and what is stored", async () => {
	const { otto, say, stored, written } = await openOtto(
		{},
		{},
		{ factory: { read: async () => waiting(TOKEN) }, script: [ASK_WHY] },
	);
	const reply = await say("why is it waiting?");
	// The tool's result is an entry of the Conversation; the Snapshot's copy is only in what was committed.
	for (const text of [reply, await stored(), written.join("\n")]) {
		expect(text).toContain("Is [redacted] the key?");
		expect(text).not.toContain("secretSECRET");
	}
	expect(await otto.auditRecords({ limit: 5 })).toEqual([]);
});

it("keeps a credential in a Snapshot from before Otto held it out of the tool's stored result", async () => {
	const late = "late-secretSECRET-credential";
	let known = false;
	const { say, written } = await openOtto(
		{},
		{},
		{
			github: { ...NO_GITHUB, scrub: (text) => (known ? text.replaceAll(late, "[redacted]") : text) },
			factory: {
				read: async () => (known ? { ok: false, failure: { kind: "bridge_unreachable" } } : waiting(late)),
			},
			script: [ASK_WHY],
		},
	);
	await say("why is it waiting?");
	expect(written.join("\n")).toContain(`Is ${late} the key?`);
	known = true;
	const before = written.length;
	expect(await say("why is it waiting?")).toContain("bridge_unreachable");
	const since = written.slice(before).join("\n");
	expect(since).toContain("Is [redacted] the key?");
	expect(since).not.toContain("secretSECRET");
});

it("keeps the Notion token in a GitHub issue out of the tool's stored result", async () => {
	const issue = {
		ref: "geut/otto#20",
		title: `Rotate ${TOKEN}`,
		state: "open",
		stateReason: null,
		author: "dpaez",
		labels: [],
		assignees: [],
		milestone: null,
		createdAt: "2026-12-04T10:00:00Z",
		updatedAt: "2026-12-04T10:00:00Z",
		closedAt: null,
		url: "https://github.com/geut/otto/issues/20",
		body: "",
		comments: [],
		commentCount: 0,
		pullRequest: false,
	};
	const { say, written } = await openOtto(
		{},
		{},
		{
			github: { ...NO_GITHUB, issue: async () => ({ ok: true, data: issue }) },
			script: [{ line: /^read the issue/, tool: "github_issue", args: { ref: "geut/otto#20" } }],
		},
	);
	await say("read the issue");
	expect(written.join("\n")).toContain("Rotate [redacted]");
	expect(written.join("\n")).not.toContain("secretSECRET");
});

// A required key of the bridge's ticket, and a value of one.
it.each(["attention", "waiting_for_user"])(
	"reads the factory as ever with %s set as the Notion token",
	async (token) => {
		const { say } = await openOtto({}, { token }, { factory: { read: async () => waiting("K1") }, script: [ASK_WHY] });
		const reply = await say("why is it waiting?");
		expect(reply).toContain("Is K1 the key?");
		expect(reply).toContain("waiting_for_user");
		expect(reply).not.toContain("[redacted]");
	},
);

// The name of a tool, and the key of a ticket.
it.each([
	["linear_project_search", "linear_project_search", { text: "Otto" }, "no_credential"],
	[WAITING, "factory_ticket", { ticket: WAITING }, "Is K1 the key?"],
])("calls the other tools as ever with %s set as the Notion token", async (token, tool, args, answer) => {
	const { say } = await openOtto(
		{},
		{ token },
		{ factory: { read: async () => waiting("K1") }, script: [{ line: /^go/, tool, args }] },
	);
	const reply = await say("go");
	expect(reply).toContain(`${tool} `);
	expect(reply).toContain(answer);
	expect(reply).not.toContain("redacted");
});
