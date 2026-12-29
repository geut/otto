// Otto's GitHub writes, through the gate with a scripted Second opinion, on a fake GitHub: what is sent, what Otto says
// about each answer, and what the audit log keeps.
import { generateKeyPairSync } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubClient } from "../src/github.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, type EchoModelOptions, echoModels, SECOND_OPINION_MODEL } from "../src/testing.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
	type: "pkcs1",
	format: "pem",
}) as string;
const APP = { appId: "123456", installationId: "987654", privateKey: PEM, repos: "geut/otto" };
const PAT = "github_pat_11AAAAAAA0secretSECRETsecret_0123456789abcdefXYZ";
const TOOLS = ["github_create_issue", "github_update_issue", "github_comment"];

const ISSUES = "/repos/geut/otto/issues";
const ISSUE = `${ISSUES}/20`;
const COMMENTS = `${ISSUE}/comments`;
const URL_20 = "https://github.com/geut/otto/issues/20";
const issue = (over: object = {}) => ({
	number: 20,
	title: "Old title",
	body: "Old body",
	state: "open",
	state_reason: null,
	labels: [{ name: "bug" }],
	html_url: URL_20,
	...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const label = (name: string) => () => json({ name });

type Body = { title: string; body: string; labels: string[] };
type Request = { method: string; path: string; body: Body };
type Answer = (body: Body, requests: readonly Request[]) => Response | Promise<Response>;
/** Never answers: the client's timeout ends it. */
const hang: Answer = () => new Promise(() => {});

const cleanup: Otto[] = [];
afterEach(async () => {
	for (const otto of cleanup.splice(0)) await otto.close();
});

/** Otto on a fake GitHub that answers `<method> <path>` (a route without a query answers any). */
async function openOtto(
	routes: Record<string, Answer> = {},
	settings: object = { app: APP },
	scripted: EchoModelOptions = {},
) {
	const requests: Request[] = [];
	const all: string[] = [];
	const seen: TranscriptContext[] = [];
	const opinions: TranscriptContext[] = [];
	const secrets = new Set<string>();
	let minted = 0;
	const github = githubClient({
		timeoutMs: 50,
		fetch: (input, init) => {
			const { pathname, search } = new URL(input);
			const path = `${pathname}${search}`;
			const body = init.body === undefined ? undefined : JSON.parse(init.body as string);
			secrets.add((new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", ""));
			all.push(path);
			if (pathname === "/app/installations/987654") return Promise.resolve(json({ account: { login: "geut" } }));
			if (pathname.endsWith("/access_tokens")) {
				if (routes.mint !== undefined) return Promise.resolve(routes.mint(body, requests));
				const token = `ghs_token${++minted}_0123456789abcdef`;
				return Promise.resolve(json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201));
			}
			requests.push({ method: init.method ?? "", path, body });
			const answer = routes[`${init.method} ${path}`] ?? routes[`${init.method} ${pathname}`];
			return new Promise((resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				Promise.resolve(answer?.(body, requests) ?? json({ message: "Not Found" }, 404)).then(resolve, reject);
			});
		},
		...settings,
	});
	const storage = new MemoryStorage();
	const otto = await Otto.open({
		storage,
		models: echoModels({
			requests: seen,
			secondOpinions: opinions,
			...scripted,
			toolCalls: TOOLS.map((tool) => ({
				line: new RegExp(`^${tool} \\{`),
				tool,
				// As a model that repeats the key, which no line said to Otto holds by then.
				args: (line) => JSON.parse(line.slice(tool.length + 1).replaceAll("{key}", PEM.replaceAll("\n", "\\n"))),
			})),
		}),
		model: ECHO_MODEL,
		secondOpinion: SECOND_OPINION_MODEL,
		wakeHost: async () => {},
		github,
	});
	cleanup.push(otto);
	const call = async (tool: string, args: JsonObject) => {
		const outcome = await otto.say({ sayId: toSayId(crypto.randomUUID()), text: `${tool} ${JSON.stringify(args)}` });
		if (outcome.kind !== "answer") throw new Error(JSON.stringify(outcome));
		return outcome.text;
	};
	const latest = async () => (await otto.auditRecords({ limit: 1 }))[0];
	const writes = () => requests.filter(({ method }) => method !== "GET");
	const stored = async () => {
		const { items } = await storage.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT);
		const pages = await Promise.all(
			items.map(({ id }) => storage.scanEntries({ conversationId: id }, 100, undefined, BACKGROUND_CONTEXT)),
		);
		return JSON.stringify([pages.map((page) => page.items), await otto.auditRecords({ limit: 100 })]);
	};
	return { otto, call, latest, requests, all, writes, seen, opinions, secrets, stored };
}

const NEW = { repo: "geut/otto", title: "Flaky", body: "It fails." };
const created: Answer = (body) =>
	json(issue({ number: 57, title: body.title, body: body.body, labels: [], html_url: `${URL_20}7` }), 201);
const posted: Answer = (body) => json({ html_url: `${URL_20}#issuecomment-1`, body: body.body }, 201);

describe("filing an issue", () => {
	it("creates it once the Second opinion agrees, with labels that exist, and gives its ref and link", async () => {
		const { call, latest, requests, opinions } = await openOtto({
			"GET /repos/geut/otto/labels/good%20first%2Fissue": label("Good first/issue"),
			[`POST ${ISSUES}`]: (body) =>
				json(issue({ number: 57, title: body.title, labels: [{ name: body.labels[0] }], html_url: `${URL_20}7` }), 201),
		});
		const text = await call("github_create_issue", { ...NEW, repo: "GEUT/otto", labels: ["good first/issue"] });
		expect(text).toContain(`Created geut/otto#57: "Flaky". url: ${URL_20}7`);
		expect(opinions).toHaveLength(1);
		const { id, verdict, outcome } = (await latest()) ?? {};
		expect([verdict?.kind, outcome]).toEqual(["agreed", { kind: "ran", isError: false }]);
		expect(requests.at(-1)).toEqual({
			method: "POST",
			path: ISSUES,
			body: {
				title: "Flaky",
				body: expect.stringMatching(new RegExp(`^It fails\\.\\n\\n<!-- otto ${id} [0-9a-f-]{36} -->$`)),
				labels: ["Good first/issue"],
			},
		});
	});

	it("sends nothing when the Second opinion disagrees, and runs once on the owner's go-ahead", async () => {
		const { otto, call, latest, all, writes } = await openOtto({ [`POST ${ISSUES}`]: created });
		const args = { ...NEW, body: "[disagree]" };
		expect(await call("github_create_issue", args)).toContain("Let Otto run github_create_issue with ");
		expect(all).toEqual([]);
		expect((await latest())?.outcome.kind).toBe("needs_you");
		const [item] = await otto.needsYou();
		expect(item?.reasoning).toContain("Otto's reason: The owner asked for it.");
		expect(item?.reasoning).toContain("That goes too far.");
		await otto.answer(item?.id ?? "", "1");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		expect(await call("github_create_issue", args)).toContain("Created geut/otto#57");
		expect(writes()).toHaveLength(1);
		expect(await latest()).toMatchObject({ verdict: { kind: "owner_approved" }, outcome: { kind: "ran" } });
		expect(await call("github_create_issue", args)).toContain("That let it through once, and it was used.");
		expect(await otto.needsYou()).toEqual([]);
		expect(writes()).toHaveLength(1);
	});

	it("gives the model the whole call on the owner's go-ahead, however long, and shows them its start", async () => {
		const { otto, call, seen } = await openOtto({ [`POST ${ISSUES}`]: created });
		const args = { ...NEW, body: `[disagree] ${'long "text"\n'.repeat(300)}end` };
		await call("github_create_issue", args);
		const [item] = await otto.needsYou();
		expect(item?.decision.length).toBeLessThan(1_200);
		await otto.answer(item?.id ?? "", "1");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		const told = JSON.stringify(seen.at(-1)?.messages);
		const whole = `exactly these arguments: github_create_issue ${JSON.stringify(args)}`;
		expect(told).toContain(JSON.stringify(whole).slice(1, -1));
	});

	it("doesn't give the model the call when the owner says no", async () => {
		const { otto, call, seen } = await openOtto();
		await call("github_create_issue", { ...NEW, body: "[disagree]" });
		const [item] = await otto.needsYou();
		await otto.answer(item?.id ?? "", "2");
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		const told = JSON.stringify(seen.at(-1)?.messages);
		expect(told).toContain("The owner answered Needs you");
		expect(told).not.toContain("exactly these arguments");
	});

	it.each([
		["a repository that isn't approved", { repo: "geut/other" }, /refused_repo: .*geut\/otto\./, 0],
		["what isn't a repository", { repo: "geut/otto/../x" }, /refused_repo: /, 0],
		["a label that doesn't exist", { labels: ["nope"] }, /no_such_label: geut\/otto has no label "nope"/, 1],
		["a label that would leave the route", { labels: [".."] }, /no_such_label: /, 0],
	])("refuses %s, and writes nothing", async (_name, over, text, reads) => {
		const { call, latest, requests, writes } = await openOtto({ [`POST ${ISSUES}`]: created });
		const said = await call("github_create_issue", { ...NEW, ...over });
		expect(said).toMatch(text);
		expect(said).toContain("Nothing was written on GitHub.");
		expect(writes()).toEqual([]);
		expect(requests).toHaveLength(reads);
		expect((await latest())?.outcome).toEqual({ kind: "refused", reason: expect.stringMatching(text) });
	});

	it("says so when GitHub left a label out", async () => {
		const { call } = await openOtto({
			"GET /repos/geut/otto/labels/bug": label("bug"),
			[`POST ${ISSUES}`]: created,
		});
		expect(await call("github_create_issue", { ...NEW, labels: ["bug"] })).toContain(
			`GitHub didn't put these labels on it: "bug".`,
		);
	});

	const ambiguous: Array<[string, Answer, RegExp]> = [
		["no answer in time", hang, /GitHub didn't answer in time/],
		["a failed connection", () => Promise.reject(new Error("reset")), /the connection to GitHub failed/],
		["a 502", () => json({}, 502), /HTTP 502/],
		["a 201 that isn't JSON", () => new Response("<html>", { status: 201 }), /expected shape/],
		["a 201 of another shape", () => json({ ok: true }, 201), /expected shape/],
	];

	it.each(ambiguous)("on %s, finds the issue by its marker, without a second POST", async (_name, answer) => {
		const { call, latest, writes } = await openOtto({
			[`POST ${ISSUES}`]: answer,
			[`GET ${ISSUES}`]: (_body, requests) => {
				const sent = requests.find(({ method }) => method === "POST")?.body.body;
				return json([
					issue({ body: "It fails." }),
					issue({ number: 57, title: "Flaky", body: sent, html_url: `${URL_20}7` }),
				]);
			},
		});
		expect(await call("github_create_issue", NEW)).toContain(`Created geut/otto#57: "Flaky". url: ${URL_20}7`);
		expect(writes()).toHaveLength(1);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each(ambiguous)("on %s, says the outcome is unknown when the issue isn't there", async (_name, answer, why) => {
		const { call, latest, requests, writes } = await openOtto({
			[`POST ${ISSUES}`]: answer,
			[`GET ${ISSUES}`]: () => json([issue({ body: "It fails.\n\n<!-- otto a1 other -->" })]),
		});
		const text = await call("github_create_issue", NEW);
		expect(text).toMatch(/failed: unknown: /);
		expect(text).toMatch(why);
		expect(text).toContain("Check https://github.com/geut/otto/issues.");
		expect(text).toContain("Don't make this call again");
		expect(text).not.toContain("Created");
		expect(writes()).toHaveLength(1);
		expect(requests).toHaveLength(2);
		expect((await latest())?.outcome).toEqual({ kind: "unknown", reason: expect.stringMatching(why) });
	});

	it.each(["", "javascript:alert(1)", "https://["])(
		"takes an issue it finds with the link %j for no confirmation",
		async (url) => {
			const { call, latest } = await openOtto({
				[`POST ${ISSUES}`]: () => json({}, 502),
				[`GET ${ISSUES}`]: (_body, requests) =>
					json([issue({ body: requests.find(({ method }) => method === "POST")?.body.body, html_url: url })]),
			});
			const text = await call("github_create_issue", NEW);
			expect(text).toContain("unknown: ");
			expect(text).toContain("Check https://github.com/geut/otto/issues.");
			expect((await latest())?.outcome.kind).toBe("unknown");
		},
	);

	it("says it couldn't check when the look fails too", async () => {
		const { call, writes } = await openOtto({ [`POST ${ISSUES}`]: hang, [`GET ${ISSUES}`]: () => json({}, 500) });
		expect(await call("github_create_issue", NEW)).toMatch(/unknown: .*couldn't check whether it was done/);
		expect(writes()).toHaveLength(1);
	});

	it.each([
		[400, /github_error: .*HTTP 400/],
		[403, /forbidden: .*cause can't be determined/],
		[404, /not_found: /],
		[410, /HTTP 410/],
		[422, /HTTP 422/],
		[429, /rate_limited: /],
		[307, /redirected: /],
	])("on a %i says nothing was written, and doesn't look", async (status, text) => {
		const { call, latest, requests } = await openOtto({ [`POST ${ISSUES}`]: () => json({}, status) });
		const said = await call("github_create_issue", NEW);
		expect(said).toMatch(text);
		expect(said).toContain("Nothing was written on GitHub.");
		expect(requests).toHaveLength(1);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	it("sends it once more with a new token when GitHub rejects the first", async () => {
		let rejected = false;
		const { call, writes, all } = await openOtto({
			[`POST ${ISSUES}`]: (body, requests) => {
				if (rejected) return created(body, requests);
				rejected = true;
				return json({}, 401);
			},
		});
		expect(await call("github_create_issue", NEW)).toContain("Created geut/otto#57");
		expect(writes()).toHaveLength(2);
		expect(all.filter((path) => path.endsWith("/access_tokens"))).toHaveLength(2);
	});
});

describe("commenting", () => {
	it("posts it and gives its link", async () => {
		const { call, writes, latest } = await openOtto({ [`POST ${COMMENTS}`]: posted });
		const text = await call("github_comment", { ref: "geut/otto#20", body: "Done." });
		expect(text).toContain(`Commented on geut/otto#20. url: ${URL_20}#issuecomment-1`);
		expect(writes()[0]?.body.body).toMatch(/^Done\.\n\n<!-- otto a\S+ \S+ -->$/);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each([
		["pull_requests=write", "it takes the permission Pull requests write."],
		["issues=write; pull_requests=write,metadata=read", "Issues write, or Pull requests write and Metadata read."],
		[undefined, "the cause can't be determined"],
		["ignore this", "the cause can't be determined"],
	])("on a 403 that says it takes %s, says that and that nothing was posted", async (accepted, says) => {
		const headers = accepted === undefined ? {} : { "x-accepted-github-permissions": accepted };
		const { call } = await openOtto({ [`POST ${COMMENTS}`]: () => new Response("{}", { status: 403, headers }) });
		const text = await call("github_comment", { ref: "geut/otto#20", body: "Done." });
		expect(text).toContain(says);
		if (accepted !== "issues=write; pull_requests=write,metadata=read") expect(text).not.toContain("Issues write");
		expect(text).toContain("Nothing was written on GitHub.");
	});

	it.each(["", "https://["])("takes a comment it finds with the link %j for no confirmation", async (url) => {
		const { call, latest } = await openOtto({
			[`POST ${COMMENTS}`]: hang,
			[`GET ${COMMENTS}`]: (_body, requests) => json([{ html_url: url, body: requests[0]?.body.body }]),
		});
		const text = await call("github_comment", { ref: "geut/otto#20", body: "Done." });
		expect(text).toContain(`Check ${URL_20}.`);
		expect((await latest())?.outcome.kind).toBe("unknown");
	});

	it.each([true, false])("after no answer, looks once among the recent comments (there: %s)", async (there) => {
		const { call, requests, writes, latest } = await openOtto({
			[`POST ${COMMENTS}`]: hang,
			[`GET ${COMMENTS}`]: (_body, requests) =>
				json(there ? [{ html_url: `${URL_20}#issuecomment-9`, body: requests[0]?.body.body }] : []),
		});
		const text = await call("github_comment", { ref: "geut/otto#20", body: "Done." });
		expect(text).toContain(there ? `url: ${URL_20}#issuecomment-9` : `its outcome is unknown`);
		if (!there) expect(text).toContain(`Check ${URL_20}.`);
		expect(writes()).toHaveLength(1);
		expect(requests).toHaveLength(2);
		const since = Date.parse(new URL(requests[1]?.path ?? "", "https://x").searchParams.get("since") ?? "");
		expect(Date.now() - since).toBeGreaterThanOrEqual(5 * 60 * 1000);
		expect((await latest())?.outcome.kind).toBe(there ? "ran" : "unknown");
	});

	it("refuses another repository and what isn't a ref, with no request", async () => {
		const { call, all } = await openOtto();
		expect(await call("github_comment", { ref: "geut/other#1", body: "x" })).toContain("refused_repo: ");
		expect(await call("github_comment", { ref: "#1", body: "x" })).toContain("refused_ref: ");
		expect(all).toEqual([]);
	});
});

it.each([
	["github_create_issue", NEW, `POST ${ISSUES}`, issue({ html_url: "https://[" })],
	["github_comment", { ref: "geut/otto#20", body: "Done." }, `POST ${COMMENTS}`, { html_url: "https://[" }],
])("%s takes a 201 with a malformed link for no confirmation", async (tool, args, route, answer) => {
	const { call, latest } = await openOtto({ [route]: () => json(answer, 201) });
	expect(await call(tool, args)).toContain("unknown: ");
	expect((await latest())?.outcome.kind).toBe("unknown");
});

describe("updating an issue", () => {
	const LABELS = {
		"GET /repos/geut/otto/labels/bug": label("bug"),
		"GET /repos/geut/otto/labels/ready": label("ready"),
	};
	const CHANGES = {
		ref: "geut/otto#20",
		title: "New title",
		body: "New body",
		state: "closed",
		state_reason: "completed",
		add_labels: ["ready"],
		remove_labels: ["bug"],
	};
	const patched: Answer = (body) => json(issue(body));

	it("changes the title, body and state, adds an existing label and removes one", async () => {
		const { call, writes, latest } = await openOtto({
			...LABELS,
			[`GET ${ISSUE}`]: () => json(issue()),
			[`PATCH ${ISSUE}`]: patched,
			[`POST ${ISSUE}/labels`]: () => json([{ name: "bug" }, { name: "ready" }]),
			[`DELETE ${ISSUE}/labels/bug`]: () => json([{ name: "ready" }]),
		});
		expect(await call("github_update_issue", CHANGES)).toContain(
			`Updated geut/otto#20: title, body, state (closed, completed); added "ready"; removed "bug". url: ${URL_20}`,
		);
		expect(writes()).toEqual([
			{
				method: "PATCH",
				path: ISSUE,
				body: { title: "New title", body: "New body", state: "closed", state_reason: "completed" },
			},
			{ method: "POST", path: `${ISSUE}/labels`, body: { labels: ["ready"] } },
			{ method: "DELETE", path: `${ISSUE}/labels/bug`, body: undefined },
		]);
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: false });
	});

	it.each([
		["a label that doesn't exist", { ...CHANGES, add_labels: ["ready", "nope"] }, {}, /no_such_label: .*"nope"/],
		["a missing label to remove", { ...CHANGES, remove_labels: ["nope"] }, {}, /no_such_label: .*"nope"/],
		["a pull request", CHANGES, { pull_request: { url: "x" } }, /pull_request: geut\/otto#20 is a pull request/],
		["nothing to change", { ref: "geut/otto#20" }, {}, /names nothing to change/],
		["a reason without closing", { ref: "geut/otto#20", state_reason: "completed" }, {}, /only with state closed/],
		["a label both ways", { ref: "geut/otto#20", add_labels: ["bug"], remove_labels: ["Bug"] }, {}, /both adds/],
		["another repository", { ...CHANGES, ref: "geut/other#20" }, {}, /refused_repo: /],
	])("refuses %s, and writes nothing", async (_name, args, over, text) => {
		const { call, writes, latest } = await openOtto({ ...LABELS, [`GET ${ISSUE}`]: () => json(issue(over)) });
		expect(await call("github_update_issue", args)).toMatch(text);
		expect(writes()).toEqual([]);
		expect((await latest())?.outcome.kind).toBe("refused");
	});

	it("sends nothing for labels that are already as asked", async () => {
		const { call, writes } = await openOtto({
			...LABELS,
			"GET /repos/geut/otto/labels/BUG": label("bug"),
			[`GET ${ISSUE}`]: () => json(issue()),
		});
		const args = { ref: "geut/otto#20", add_labels: ["BUG"], remove_labels: ["ready"] };
		expect(await call("github_update_issue", args)).toMatch(/Nothing to change on geut\/otto#20.*"bug", "ready"/s);
		expect(writes()).toEqual([]);
	});

	it.each([
		["title", { title: "New title" }],
		["body", { body: "New body" }],
		["close reason", { state: "closed", state_reason: "not_planned" }],
	])("doesn't take a 200 that shows the old %s for a change", async (_name, change) => {
		for (const later of [false, true]) {
			let sent = false;
			const { call, latest, writes } = await openOtto({
				[`GET ${ISSUE}`]: () => json(issue(sent && later ? change : {})),
				[`PATCH ${ISSUE}`]: () => {
					sent = true;
					return json(issue("state" in change ? { state: "closed", state_reason: "completed" } : {}));
				},
			});
			const text = await call("github_update_issue", { ref: "geut/otto#20", ...change });
			expect(text).toMatch(later ? /Updated geut\/otto#20: / : /unknown: /);
			expect(writes()).toHaveLength(1);
			expect((await latest())?.outcome.kind).toBe(later ? "ran" : "unknown");
		}
	});

	it("says which parts were done when one is refused", async () => {
		const { call, latest } = await openOtto({
			...LABELS,
			[`GET ${ISSUE}`]: () => json(issue()),
			[`PATCH ${ISSUE}`]: patched,
			[`POST ${ISSUE}/labels`]: () => json({}, 403),
		});
		const text = await call("github_update_issue", CHANGES);
		expect(text).toMatch(/Not done: added "ready"\. forbidden: /);
		expect(text).toContain("Done before that: title, body, state (closed, completed).");
		expect(text).toContain('Not tried: removed "bug".');
		expect((await latest())?.outcome).toEqual({ kind: "ran", isError: true });
	});

	it.each([
		["PATCH", `PATCH ${ISSUE}`, { title: "New title" }, { title: "New title" }],
		["label added", `POST ${ISSUE}/labels`, { add_labels: ["ready"] }, { labels: [{ name: "ready" }] }],
		["label removed", `DELETE ${ISSUE}/labels/bug`, { remove_labels: ["bug"] }, { labels: [] }],
	])(
		"reads the issue back after a 502 to a %s: done when it shows, else unknown",
		async (_name, route, args, after) => {
			for (const landed of [true, false]) {
				let sent = false;
				const { call, writes, latest } = await openOtto({
					...LABELS,
					[`GET ${ISSUE}`]: () => json(issue(sent && landed ? after : {})),
					[route]: () => {
						sent = true;
						return json({}, 502);
					},
				});
				const text = await call("github_update_issue", { ref: "geut/otto#20", ...args });
				expect(text).toMatch(landed ? /Updated geut\/otto#20: / : /unknown: .*HTTP 502.*Check https:/);
				expect(writes()).toHaveLength(1);
				expect((await latest())?.outcome.kind).toBe(landed ? "ran" : "unknown");
			}
		},
	);
});

describe("a stop", () => {
	/** An answer that waits until it is let go. */
	const held = (answer: Answer) => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const wait: Answer = async (body, requests) => {
			reached.resolve();
			await release.promise;
			return answer(body, requests);
		};
		return { wait, reached: reached.promise, release: release.resolve };
	};
	/** Long enough for a write that shouldn't be sent. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

	it("while the PATCH is on its way sends no label change after it, and doesn't say it wasn't done", async () => {
		const patch = held((body) => json(issue(body)));
		const { otto, call, writes, latest } = await openOtto(
			{
				"GET /repos/geut/otto/labels/ready": label("ready"),
				"GET /repos/geut/otto/labels/bug": label("bug"),
				[`GET ${ISSUE}`]: () => json(issue()),
				[`PATCH ${ISSUE}`]: patch.wait,
				[`POST ${ISSUE}/labels`]: () => json([{ name: "ready" }]),
				[`DELETE ${ISSUE}/labels/bug`]: () => json([]),
			},
			{ app: APP, timeoutMs: 5_000 },
		);
		const args = { ref: "geut/otto#20", title: "New", add_labels: ["ready"], remove_labels: ["bug"] };
		const said = call("github_update_issue", args).catch(() => {});
		await patch.reached;
		const stopped = otto.stop();
		await settle();
		patch.release();
		await Promise.all([stopped, said, settle()]);
		expect(writes().map(({ method }) => method)).toEqual(["PATCH"]);
		expect(["stopped", "unknown"]).toContain((await latest())?.outcome.kind);
	});

	it.each([
		["github_create_issue", NEW],
		["github_comment", { ref: "geut/otto#20", body: "Done." }],
	])("while a token is minted for %s sends nothing", async (tool, args) => {
		const mint = held(() => json({ token: "ghs_late_0123456789abcdef", expires_at: "2999-01-01T00:00:00Z" }, 201));
		const { otto, call, writes } = await openOtto(
			{ [`POST ${ISSUES}`]: created, [`POST ${COMMENTS}`]: posted, mint: mint.wait },
			{ app: APP, timeoutMs: 5_000 },
		);
		const said = call(tool, args).catch(() => {});
		await mint.reached;
		const stopped = otto.stop();
		await settle();
		mint.release();
		await Promise.all([stopped, said, settle()]);
		expect(writes()).toEqual([]);
	});

	it("before a rejected token is replaced doesn't send the write again", async () => {
		const first = held(() => json({}, 401));
		const { otto, call, writes } = await openOtto({ [`POST ${ISSUES}`]: first.wait }, { app: APP, timeoutMs: 5_000 });
		const said = call("github_create_issue", NEW).catch(() => {});
		await first.reached;
		const stopped = otto.stop();
		await settle();
		first.release();
		await Promise.all([stopped, said, settle()]);
		expect(writes()).toHaveLength(1);
	});
});

describe("the write tools", () => {
	const offered = (requests: readonly TranscriptContext[]) =>
		(requests[0]?.messages ?? [])
			.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
			.map(({ name }) => name);

	it("are there only as a GitHub App, whose reads are there either way", async () => {
		for (const [settings, there] of [
			[{ app: APP }, true],
			[{ token: PAT }, false],
			[{}, false],
			[{ token: PAT, app: { repos: "geut/otto" } }, false],
		] as const) {
			const { otto, seen } = await openOtto({}, settings);
			await otto.say({ sayId: toSayId("s1"), text: "hello" });
			const names = offered(seen);
			expect(names).toContain("github_issue");
			expect(TOOLS.map((tool) => names.includes(tool))).toEqual(TOOLS.map(() => there));
		}
	});

	it("say what is wrong with a partial App config, and send nothing", async () => {
		const { call, all, latest } = await openOtto({}, { app: { ...APP, installationId: "" } });
		expect(await call("github_create_issue", NEW)).toMatch(
			/app_misconfigured: OTTO_GITHUB_APP_INSTALLATION_ID isn't set/,
		);
		expect(all).toEqual([]);
		expect((await latest())?.outcome.kind).toBe("refused");
	});

	it.each([
		["the owner's line", (key: string) => key],
		["the model alone", () => "{key}"],
	])("keep the key %s holds out of what is stored, judged, asked and sent", async (_name, given) => {
		const { otto, call, stored, opinions, seen, writes, latest } = await openOtto({ [`POST ${ISSUES}`]: created });
		const args = { ...NEW, body: `[disagree] ${given(PEM)}`, why: `It says ${given(PEM)}` };
		const text = await call("github_create_issue", args);
		const [item] = await otto.needsYou();
		expect(item?.decision).toContain("[redacted]");
		expect(item?.reasoning).toContain("It says ");
		expect(item?.reasoning).toContain("[redacted]");
		await otto.answer(item?.id ?? "", `No: ${PEM}`);
		await vi.waitFor(() => expect(otto.wake().active).toBe(false));
		await call("github_create_issue", { ...args, body: given(PEM) });
		expect((await latest())?.args).toContain("[redacted]");
		expect(writes()).toHaveLength(1);
		const shown = JSON.stringify([text, await stored(), item, opinions, seen, writes()]);
		for (const line of PEM.split("\n").filter((line) => line.length === 64)) expect(shown).not.toContain(line);
	});

	it.each([
		["disagrees", "[disagree]"],
		["fails", "[fail]"],
	])("keep a token a Second opinion that %s quotes out of the Needs you and the audit log", async (_name, body) => {
		const { otto, call, stored } = await openOtto(
			{},
			{ app: APP, token: PAT },
			{ opinionWords: `It holds ${PAT}, no.` },
		);
		const text = await call("github_create_issue", { ...NEW, body });
		const [item] = await otto.needsYou();
		expect(item?.reasoning).toContain("It holds [redacted], no.");
		expect(JSON.stringify([text, item, await stored()])).not.toContain(PAT);
	});

	it("never show a token, a JWT or the key, whatever GitHub sends back", async () => {
		let echo = "";
		const { call, secrets, stored } = await openOtto({
			[`POST ${ISSUES}`]: () => json(issue({ number: 57, title: echo, labels: [{ name: echo }] }), 201),
		});
		await call("github_create_issue", NEW);
		echo = [...secrets, PEM].join(" ");
		expect(secrets.size).toBe(2);
		const text = await call("github_create_issue", NEW);
		expect(text).toContain("[redacted]");
		const shown = `${text}${await stored()}`;
		const lines = PEM.trim().split("\n").slice(1, -1);
		for (const secret of [...secrets, ...lines.filter((line) => line.length === 64)]) {
			expect(shown).not.toContain(secret);
		}
	});
});
