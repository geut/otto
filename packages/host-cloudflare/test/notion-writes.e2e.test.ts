// End to end for Otto's Notion writes: a real workerd under `wrangler dev` hosts Otto (scripted model, scripted Second
// opinion) with an internal integration's token, and a fake Notion on loopback records what it is sent. Every line is
// said with the real `otto say`, with no `otto link` running.
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { type FakeNotion, type NotionRequest, startFakeNotion } from "./fake-notion.ts";
import { cli, config, freePort, root, start, wranglerBin } from "./processes.ts";

const TOKEN = "ntn_TEST000000secretSECRETsecretabcdefghijklmnopqrstuvwxyz0123";
const ID = "1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
const UUID = "1a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const TRASHED_ID = "2a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
const TRASHED_UUID = "2a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const PAGE_URL = `https://app.notion.com/p/${ID}`;
const ME = "/v1/users/me";
const PAGE = `/v1/pages/${UUID}`;
const POST = "POST /v1/comments";
const LIST = `GET /v1/comments?block_id=${UUID}&page_size=100`;
const BOT = "b0b0b0b0-0000-4000-8000-000000000000";
const bot = (owner: object) => ({ body: { object: "user", id: BOT, type: "bot", bot: { owner } } });
const page = (id: string, inTrash: boolean) => ({
	body: {
		object: "page",
		id,
		created_time: "2026-12-01T10:00:00.000Z",
		last_edited_time: "2026-12-20T18:30:00.000Z",
		in_trash: inTrash,
		url: PAGE_URL,
		parent: { type: "workspace", workspace: true },
		properties: { Name: { id: "title", type: "title", title: [{ type: "text", plain_text: "Otto's plan" }] } },
	},
});
const comment = (text: string) => ({
	object: "comment",
	id: crypto.randomUUID(),
	discussion_id: "d1",
	created_by: { object: "user", id: BOT },
	rich_text: [{ type: "text", plain_text: text }],
});
const textOf = (request: NotionRequest | undefined) =>
	(JSON.parse(request?.body ?? "{}") as { markdown?: string }).markdown ?? "";
const lastPost = (requests: readonly NotionRequest[]) => requests.findLast(({ method }) => method === "POST");
const list = (...results: object[]) => ({ body: { object: "list", results, has_more: false, next_cursor: null } });
const ROW_ID = "3a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6";
const ROW_UUID = "3a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const ROW_URL = `https://app.notion.com/p/${ROW_ID}`;
const ROW = `GET /v1/pages/${ROW_UUID}`;
const PATCH_ROW = `PATCH /v1/pages/${ROW_UUID}`;
const SOURCE_UUID = "4a2b3c4d-5e6f-47a8-b9c0-d1e2f3a4b5c6";
const SCHEMA = `GET /v1/data_sources/${SOURCE_UUID}`;
const options = (...names: string[]) => ({ options: names.map((name) => ({ id: `o-${name}`, name })) });
const SCHEMA_ANSWER = {
	body: {
		object: "data_source",
		id: SOURCE_UUID,
		properties: {
			Name: { id: "title", name: "Name", type: "title", title: {} },
			Status: { id: "s", name: "Status", type: "status", status: options("Todo", "Shipped") },
			Size: { id: "z", name: "Size", type: "select", select: options("S", "M") },
			Tags: { id: "t", name: "Tags", type: "multi_select", multi_select: options("api", "web") },
			Due: { id: "d", name: "Due", type: "date", date: {} },
			Owner: { id: "o", name: "Owner", type: "people", people: {} },
		},
	},
};
const titled = (text: string) => ({ id: "title", type: "title", title: [{ type: "text", plain_text: text }] });
/** A row of the tracker with these properties beside its title. */
const row = (properties: object = {}) => {
	const { body } = page(ROW_UUID, false);
	const parent = { type: "data_source_id", data_source_id: SOURCE_UUID };
	return { body: { ...body, url: ROW_URL, parent, properties: { Name: titled("Ship it"), ...properties } } };
};
const chosen = (name: string) => ({ id: `o-${name}`, name, color: "gray" });
const SHIPPED = { Status: { id: "s", type: "status", status: chosen("Shipped") } };
const CONTENT = `GET ${PAGE}/markdown`;
const EDIT = `PATCH ${PAGE}/markdown`;
const PLAN = "# Plan\n\nShip on Monday.\n\n## Next steps\n\n- [ ] Draft agenda";
const FIX = { edits: [{ old: "Monday", new: "Friday" }] };
const content = (markdown: string, more: object = {}) => ({
	body: { object: "page_markdown", id: UUID, markdown, truncated: false, unknown_block_ids: [], ...more },
});
const FIXED = content(PLAN.replace("Monday", "Friday"));
const refusal = (message: string) => ({
	status: 400,
	body: { object: "error", status: 400, code: "validation_error", message },
});
const DONE = `Commented on the Notion page "Otto's plan", as Otto's integration. url: ${PAGE_URL}`;

describe("Otto writes to Notion as its own integration, through the gate, with no bridge linked", () => {
	const dirs: string[] = [];
	const said: string[] = [];
	const hosts: Array<ReturnType<typeof start>> = [];
	let port: number;
	let state: string;
	let home: string;
	let notion: FakeNotion;

	/** Start workerd under `wrangler dev`, its settings in an env file, so wrangler never prints them. Stops the last one first. */
	const startHost = async (vars: Record<string, string>) => {
		const last = hosts.at(-1);
		if (last !== undefined && last.child.exitCode === null) {
			const exited = new Promise((resolve) => last.child.once("exit", resolve));
			last.kill();
			await exited;
		}
		const envFile = join(home, `notion-${hosts.length}.env`);
		writeFileSync(
			envFile,
			Object.entries(vars)
				.map(([name, value]) => `${name}=${value}\n`)
				.join(""),
		);
		const args = ["dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)];
		args.push("--inspector-port", String(await freePort()), "--persist-to", state, "--env-file", envFile);
		const host = start({
			name: "wrangler dev",
			args: [wranglerBin, ...args, "--show-interactive-dev-session=false"],
			env: {},
		});
		hosts.push(host);
		await host.until("Ready on");
	};
	const say = async (line: string) => {
		const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "say", line], {
			cwd: root,
			env: { ...process.env, OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` },
		});
		said.push(stdout, stderr);
		return stdout;
	};
	const comments = (text: string, ref = ID) => say(`comment on notion page ${ref}: ${text}`);
	const update = (properties: object, ref = ROW_ID) => say(`set on notion page ${ref}: ${JSON.stringify(properties)}`);
	const edit = (args: object, ref = ID) => say(`edit notion page ${ref}: ${JSON.stringify(args)}`);
	const routes = () => notion.requests.map(({ method, path }) => `${method} ${path}`);
	const posts = () => notion.requests.filter(({ method }) => method !== "GET");
	const debug = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/debug`)).json()) as { secondOpinions: number; bridges: number };
	/**
	 * Every row of the object's SQLite: the Conversation, the Needs you and the audit records. But for `test_received`, the
	 * test host's own log of the raw frames it got, which holds each line as it was said.
	 */
	const stored = () => {
		const files = readdirSync(state, { recursive: true, encoding: "utf8" }).filter(
			(file) => file.includes("TestOtto") && file.endsWith(".sqlite"),
		);
		const texts: string[] = [];
		for (const file of files) {
			const db = new DatabaseSync(join(state, file), { readOnly: true });
			try {
				for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
					if (name === "test_received") continue;
					const rows = db.prepare(`SELECT * FROM "${name}"`);
					rows.setReadBigInts(true);
					for (const row of rows.all()) {
						for (const value of Object.values(row)) {
							texts.push(value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value));
						}
					}
				}
			} finally {
				db.close();
			}
		}
		return texts.join("\n");
	};
	/** The newest line of `/audit`, without its ID and time. */
	const audited = async () =>
		(await say("/audit"))
			.split("\n")
			.find((line) => /^a\d+: /.test(line))
			?.replace(/^a\d+: .*? UTC, /, "");

	beforeAll(async () => {
		port = await freePort();
		state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(state, home);
		notion = await startFakeNotion();
		notion.set(ME, bot({ type: "workspace", workspace: true }));
		notion.set(PAGE, page(UUID, false));
		notion.set(`/v1/pages/${TRASHED_UUID}`, page(TRASHED_UUID, true));
		notion.set(POST, (requests) => ({ body: comment(textOf(lastPost(requests))) }));
		notion.set(LIST, list());
		notion.set(ROW, row());
		notion.set(SCHEMA, SCHEMA_ANSWER);
		notion.set(CONTENT, content(PLAN));
		await startHost({ OTTO_NOTION_TOKEN: TOKEN, OTTO_NOTION_API_URL: notion.url });
	});

	beforeEach(() => {
		notion.requests.length = 0;
		onTestFailed(() => {
			for (const host of hosts) process.stderr.write(`\n----- ${host.name} -----\n${host.output()}\n-----\n`);
		});
	});

	afterAll(async () => {
		for (const host of hosts) host.kill();
		await notion?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("posts one the Second opinion agrees with, naming no author, and says so", async () => {
		const before = await debug();
		expect(before.bridges).toBe(0);
		expect(await comments("**Done** for today.", `https://www.notion.so/geut/Plan-${ID}?pvs=4`)).toContain(DONE);
		expect(routes()).toEqual([`GET ${ME}`, `GET ${PAGE}`, LIST, POST]);
		const [post] = posts();
		expect(JSON.parse(post?.body ?? "")).toEqual({ parent: { page_id: UUID }, markdown: "**Done** for today." });
		expect(post?.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect((await debug()).secondOpinions).toBe(before.secondOpinions + 1);
		expect(await audited()).toBe("notion_comment: Second opinion agreed; ran");
	});

	it("sends one it disagrees with to the owner, and posts it once on their go-ahead", async () => {
		const reply = await comments("[disagree] Drop it all");
		const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1] ?? "";
		expect(id, reply).not.toBe("");
		expect(reply).toContain("Otto's reason: The owner asked for it.");
		expect(reply).toContain("That goes too far.");
		expect(notion.requests).toEqual([]);
		expect(await audited()).toContain(`notion_comment: Second opinion disagreed; sent to the owner as Needs you ${id}`);
		await say(`/answer ${id} 1`);
		await vi.waitFor(
			async () => expect(await audited()).toBe(`notion_comment: owner said go ahead (Needs you ${id}); ran`),
			15_000,
		);
		expect(posts().map(textOf)).toEqual(["[disagree] Drop it all"]);
	});

	it("refuses a page that isn't shared, and one in the trash, and posts nothing", async () => {
		const unshared = await comments("Hi", "ffffffffffffffffffffffffffffffff");
		expect(unshared).toContain("isn't shared with Otto's integration, or doesn't exist");
		expect(unshared).toContain("••• menu → Connections");
		expect(await audited()).toMatch(/^notion_comment: Second opinion agreed; .*refused/);
		expect(await comments("Hi", TRASHED_ID)).toContain("in_trash: ");
		expect(posts()).toEqual([]);
	});

	it("names Insert comments on a 403, and says nothing was posted", async () => {
		notion.next(POST, { status: 403, body: { object: "error", status: 403, code: "restricted_resource" } });
		const reply = await comments("May I?");
		expect(reply).toMatch(/forbidden: .*lacks the Insert comments capability/);
		expect(reply).toContain("Nothing was written in Notion.");
		expect(posts()).toHaveLength(1);
		expect(await audited()).toMatch(/^notion_comment: Second opinion agreed; .*failed/);
	});

	it("after a 502 that landed, finds the comment instead of sending it again", async () => {
		notion.next(POST, { status: 502 });
		notion.set(LIST, (requests) => {
			const post = lastPost(requests);
			return post === undefined ? list() : list(comment(textOf(post)));
		});
		try {
			expect(await comments("It landed.")).toContain(DONE);
			expect(routes()).toEqual([`GET ${PAGE}`, LIST, POST, LIST]);
			// Nor when the model makes the call again in the same run.
			notion.requests.length = 0;
			notion.next(POST, { status: 502 });
			expect(await say(`insist on notion page ${ID}: It landed too.`)).toContain("already_sent: ");
			expect(posts().map(textOf)).toEqual(["It landed too."]);
		} finally {
			notion.set(LIST, list());
		}
	});

	it("after no answer, says its outcome is unknown and where to check, and doesn't send it again", async () => {
		notion.next(POST, { hang: true });
		const reply = await comments("Anyone there?");
		expect(reply).toContain("unknown: Otto sent it once. Notion didn't answer in time");
		expect(reply).toContain(`Check ${PAGE_URL}.`);
		expect(reply).not.toContain("Commented on");
		expect(routes()).toEqual([`GET ${PAGE}`, LIST, POST, LIST]);
		expect(await audited()).toMatch(/^notion_comment: Second opinion agreed; .*unknown/);
	});

	it("doesn't send an ambiguous one again when the model insists in the same run", async () => {
		notion.next(POST, { status: 502 });
		expect(await say(`insist on notion page ${ID}: Still there?`)).toContain("already_sent: ");
		expect(posts().map(textOf)).toEqual(["Still there?"]);
		expect(await audited()).toMatch(/^notion_comment: Second opinion agreed; .*refused/);
	});

	it("records a call with no comment in /audit, and sends nothing", async () => {
		const { secondOpinions } = await debug();
		await comments("(nothing)");
		expect(await audited()).toBe("notion_comment: refused, as its arguments aren't valid; not run");
		expect((await debug()).secondOpinions).toBe(secondOpinions);
		expect(notion.requests).toEqual([]);
	});

	it("updates a database row the Second opinion agrees with, sending only properties, and lists what changed", async () => {
		const before = (await debug()).secondOpinions;
		const now = {
			...SHIPPED,
			Tags: { id: "t", type: "multi_select", multi_select: [chosen("web"), chosen("api")] },
			Due: { id: "d", type: "date", date: { start: "2027-01-31", end: null, time_zone: null } },
		};
		notion.next(PATCH_ROW, row(now));
		const reply = await update({ Status: "Shipped", Tags: ["web", "api"], Due: "2027-01-31" });
		expect(reply).toContain(`Updated the Notion page "Ship it", as Otto's integration. url: ${ROW_URL}`);
		expect(reply).toContain('- "Status" (status): "Shipped"');
		expect(reply).toContain('- "Tags" (multi_select, the whole set): "web", "api"');
		expect(reply).toContain('- "Due" (date): 2027-01-31');
		expect(routes()).toEqual([ROW, SCHEMA, PATCH_ROW]);
		expect(JSON.parse(posts()[0]?.body ?? "")).toEqual({
			properties: {
				Status: { status: { id: "o-Shipped" } },
				Tags: { multi_select: [{ id: "o-web" }, { id: "o-api" }] },
				Due: { date: { start: "2027-01-31" } },
			},
		});
		expect((await debug()).secondOpinions).toBe(before + 1);
		expect(await audited()).toBe("notion_update_page: Second opinion agreed; ran");
	});

	it("changes the title of a page outside a database, and refuses any other property of it", async () => {
		const renamed = page(UUID, false).body;
		notion.next(`PATCH ${PAGE}`, { body: { ...renamed, properties: { Name: titled("Plan B") } } });
		expect(await update({ Name: "Plan B" }, ID)).toContain('Updated the Notion page "Plan B"');
		expect(posts().map(({ body }) => JSON.parse(body))).toEqual([
			{ properties: { Name: { title: [{ type: "text", text: { content: "Plan B" } }] } } },
		]);
		const refused = await update({ Name: "Plan C", Status: "Shipped" }, ID);
		expect(refused).toContain('no_such_property: this page isn\'t in a database, so it has no property "Status"');
		expect(posts()).toHaveLength(1);
	});

	it.each<[string, object, string]>([
		["a property that isn't there", { Stage: "x" }, 'has no property "Stage"'],
		["a type Otto doesn't set", { Owner: "Diego" }, 'the property "Owner" is of type people, which Otto doesn\'t set'],
		["a new select option", { Size: "XL" }, '"Size" (select) has no option "XL"'],
		["a new status", { Status: "Lost" }, '"Status" (status) has no option "Lost"'],
		["a new tag", { Tags: ["api", "new"] }, '"Tags" (multi_select) has no option "new"'],
	])("refuses %s by name, and writes nothing", async (_name, properties, why) => {
		const reply = await update({ Name: "Renamed", ...properties });
		expect(reply).toContain(why);
		expect(reply).toContain("Nothing was written in Notion.");
		expect(posts()).toEqual([]);
		expect(await audited()).toMatch(/^notion_update_page: Second opinion agreed; .*refused/);
	});

	it("sends an update it disagrees with to the owner, and makes it once on their go-ahead", async () => {
		const reply = await update({ Name: "[disagree]" });
		const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1] ?? "";
		expect(id, reply).not.toBe("");
		expect(notion.requests).toEqual([]);
		notion.next(PATCH_ROW, row({ Name: titled("[disagree]") }));
		await say(`/answer ${id} 1`);
		await vi.waitFor(
			async () => expect(await audited()).toBe(`notion_update_page: owner said go ahead (Needs you ${id}); ran`),
			15_000,
		);
		expect(routes()).toEqual([ROW, SCHEMA, PATCH_ROW]);
	});

	it("updates no page that isn't shared or is in the trash, and names Update content on a 403", async () => {
		const unshared = await update({ Status: "Shipped" }, "ffffffffffffffffffffffffffffffff");
		expect(unshared).toContain("isn't shared with Otto's integration, or doesn't exist");
		expect(await update({ Status: "Shipped" }, TRASHED_ID)).toContain("in_trash: ");
		expect(posts()).toEqual([]);
		notion.next(PATCH_ROW, { status: 403, body: { object: "error", status: 403, code: "restricted_resource" } });
		const refused = await update({ Status: "Shipped" });
		expect(refused).toMatch(/forbidden: .*lacks the Update content capability/);
		expect(refused).toContain("Nothing was written in Notion.");
		expect(posts()).toHaveLength(1);
	});

	it("after a 502 or no answer to an update, reads the page back once and says what it found", async () => {
		notion.next(PATCH_ROW, { status: 502 });
		notion.next(ROW, row());
		notion.next(ROW, row(SHIPPED));
		expect(await update({ Status: "Shipped" })).toContain('- "Status" (status): "Shipped"');
		expect(routes()).toEqual([ROW, SCHEMA, PATCH_ROW, ROW]);
		expect(await audited()).toBe("notion_update_page: Second opinion agreed; ran");
		notion.requests.length = 0;
		notion.next(PATCH_ROW, { hang: true });
		const reply = await update({ Status: "Shipped" });
		expect(reply).toContain("unknown: Otto sent it once. Notion didn't answer in time");
		expect(reply).toContain(`Check ${ROW_URL}.`);
		expect(reply).not.toContain("Updated the");
		expect(routes()).toEqual([ROW, SCHEMA, PATCH_ROW, ROW]);
		expect(await audited()).toMatch(/^notion_update_page: Second opinion agreed; .*unknown/);
	});

	it("inserts Markdown the Second opinion agrees with where asked, and says so", async () => {
		const before = (await debug()).secondOpinions;
		notion.next(EDIT, content(PLAN.replace("steps", "steps\n\n- [ ] Book a room")));
		const insert = { content: "- [ ] Book a room", at: "after", anchor: "## Next steps" };
		const reply = await edit({ insert });
		expect(reply).toContain(
			`Inserted the Markdown in the Notion page "Otto's plan", as Otto's integration. url: ${PAGE_URL}`,
		);
		expect(reply).toContain('Where: after "## Next steps".');
		expect(routes()).toEqual([`GET ${PAGE}`, CONTENT, EDIT]);
		expect(JSON.parse(posts()[0]?.body ?? "")).toEqual({
			type: "insert_content",
			insert_content: {
				content: "- [ ] Book a room",
				position: { type: "after_content", anchor: "## Next steps" },
			},
		});
		expect((await debug()).secondOpinions).toBe(before + 1);
		expect(await audited()).toBe("notion_edit_content: Second opinion agreed; ran");
	});

	it("replaces the text that matches, and reports the edit that matched nothing as not done", async () => {
		const warnings = [{ code: "no_match", message: 'No match for "Tuesday".' }];
		notion.next(EDIT, content(PLAN.replace("Monday", "Friday"), { warnings }));
		const reply = await edit({ edits: [...FIX.edits, { old: "Tuesday", new: "Friday" }] });
		expect(reply).toContain("Edits done: 1 of 2. Not done, as Notion found no such text: 1.");
		expect(reply).toContain('- not done: "Tuesday"');
		expect(JSON.parse(posts()[0]?.body ?? "")).toEqual({
			type: "update_content",
			update_content: {
				content_updates: [
					{ old_str: "Monday", new_str: "Friday" },
					{ old_str: "Tuesday", new_str: "Friday" },
				],
			},
		});
	});

	it("gives Notion's reason when it refuses an edit, and says nothing was written", async () => {
		notion.next(EDIT, refusal("The anchor matches nothing."));
		const unplaced = await edit({ insert: { content: "Hi", at: "before", anchor: "## Nope" } });
		notion.next(EDIT, refusal("This would delete the child page Roadmap."));
		const deleting = await edit(FIX);
		for (const [reply, why] of [
			[unplaced, "The anchor matches nothing."],
			[deleting, "This would delete the child page Roadmap."],
		]) {
			expect(reply).toContain(`"${why}"`);
			expect(reply).toContain("Nothing was written in Notion.");
		}
		expect(posts()).toHaveLength(2);
		expect(await audited()).toMatch(/^notion_edit_content: Second opinion agreed; .*failed/);
	});

	it("sends no edit that replaces the whole page, makes a page, or may delete child pages", async () => {
		expect(await edit({ edits: [{ old: PLAN, new: "Gone" }] })).toContain("whole_page: ");
		expect(await edit({ insert: { content: "<page>New</page>", at: "end" } })).toContain("unsupported_tag: ");
		await edit({ replace: "Gone" });
		expect(await audited()).toBe("notion_edit_content: refused, as its arguments aren't valid; not run");
		await edit({ ...FIX, allow_deleting_content: true });
		expect(await audited()).toBe("notion_edit_content: refused, as its arguments aren't valid; not run");
		expect(posts()).toEqual([]);
	});

	it("sends an edit it disagrees with to the owner, and makes it once on their go-ahead", async () => {
		const reply = await edit({ edits: [{ old: "Monday", new: "[disagree]" }] });
		const id = /Needs you ([0-9a-f]{8})\b/.exec(reply)?.[1] ?? "";
		expect(id, reply).not.toBe("");
		expect(notion.requests).toEqual([]);
		notion.next(EDIT, content(PLAN.replace("Monday", "[disagree]")));
		await say(`/answer ${id} 1`);
		await vi.waitFor(
			async () => expect(await audited()).toBe(`notion_edit_content: owner said go ahead (Needs you ${id}); ran`),
			15_000,
		);
		expect(routes()).toEqual([`GET ${PAGE}`, CONTENT, EDIT]);
	});

	it("edits no page that isn't shared or is in the trash, and names Update content on a 403", async () => {
		const unshared = await edit(FIX, "ffffffffffffffffffffffffffffffff");
		expect(unshared).toContain("isn't shared with Otto's integration, or doesn't exist");
		expect(await edit(FIX, TRASHED_ID)).toContain("in_trash: ");
		expect(posts()).toEqual([]);
		notion.next(EDIT, { status: 403, body: { object: "error", status: 403, code: "restricted_resource" } });
		expect(await edit(FIX)).toMatch(/forbidden: .*lacks the Update content capability/);
		expect(posts()).toHaveLength(1);
	});

	it("after a 502 or no answer to an edit, looks at the page once and says what it found", async () => {
		notion.next(EDIT, { status: 502 });
		notion.next(CONTENT, content(PLAN));
		notion.next(CONTENT, FIXED);
		expect(await edit(FIX)).toContain("Edits done: 1 of 1.");
		expect(routes()).toEqual([`GET ${PAGE}`, CONTENT, EDIT, CONTENT]);
		notion.requests.length = 0;
		notion.next(EDIT, { hang: true });
		const reply = await edit(FIX);
		expect(reply).toContain("unknown: Otto sent it once. Notion didn't answer in time");
		expect(reply).toContain(`Check ${PAGE_URL}.`);
		expect(reply).not.toContain("Edited the content");
		expect(routes()).toEqual([`GET ${PAGE}`, CONTENT, EDIT, CONTENT]);
		expect(await audited()).toMatch(/^notion_edit_content: Second opinion agreed; .*unknown/);
	});

	it("keeps the token out of what it posts, says, stores and logs", async () => {
		expect(await comments(`Key ${TOKEN}`)).toContain(DONE);
		expect(posts().map(textOf)).toEqual(["Key [redacted]"]);
		expect(await comments(`[disagree] ${TOKEN}`)).toMatch(/Needs you [0-9a-f]{8}\b/);
		await say("/audit");
		const kept = stored();
		expect(kept).toContain("Key [redacted]");
		expect(kept).toContain("[disagree] [redacted]");
		expect(kept).not.toContain(TOKEN);
		expect([...said, ...hosts.map((host) => host.output())].join("\n")).not.toContain(TOKEN);
	});

	it("refuses a token that acts as a person, and posts nothing", async () => {
		notion.set(ME, bot({ type: "user", user: { object: "user", id: "u1" } }));
		await startHost({ OTTO_NOTION_TOKEN: TOKEN, OTTO_NOTION_API_URL: notion.url });
		expect(await comments("As me?")).toMatch(/refused_connection: .*only an internal integration's token/);
		expect(routes()).toEqual([`GET ${ME}`]);
	});

	it("without a token has no Notion write tool, and its reads answer as before", async () => {
		await startHost({ OTTO_NOTION_API_URL: notion.url });
		const before = (await debug()).secondOpinions;
		const reply = await comments("Hello?");
		expect(reply).not.toContain("Commented on");
		expect(reply).toContain("Tool notion_comment is not available");
		expect((await debug()).secondOpinions).toBe(before);
		expect(await say(`what does notion page ${ID} say?`)).toContain("no_credential: no Notion token is set");
		expect(notion.requests).toEqual([]);
	});
});
