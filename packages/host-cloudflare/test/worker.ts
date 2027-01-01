// Otto's host for the end-to-end tests: the real object and Worker, with a scripted model (when OTTO_MODEL is
// `faux/...`, the default here; any other gets the real models), a debug route, and a test-only route for the owner. The
// scripted model calls `factory_status` for a line about what's running, `factory_ticket` for "why is
// <ticket> paused?", `factory_stats` for "how is the factory doing?", `github_issue` for "what does <owner/repo#n> say?", `github_pull_request` for "can <owner/repo#n> merge?", `github_search` for "find <words> on github", `notion_page` for "what does notion page <url or id> say?", `notion_search` for "find <words> in notion",
// `notion_database` for "what's in notion database <url or id>?", `linear_issue` for "what does linear <ticket> say?",
// `linear_search` for "find <words> in linear", `linear_project_search` for "find project <words> in linear",
// `linear_project` for "how is linear project <url or id>?", and `ask_owner` for "unsure <topic>", "weigh <decision>" and
// "ask with no decision". The parked
// tools: `factory_reply` for "reply to <ticket>: <answer>", `factory_retry` for "retry <ticket>", `factory_start` for
// "start <owner/repo#n>", and `laptop_run` for "run <command>" ("run within <n> min: <command>" sets its deadline).
// GitHub's write tools: `github_create_issue` for "file <owner/repo> [<label>,...]: <title> / <body>",
// `github_update_issue` for "update <owner/repo#n>: <arguments as JSON>", and `github_comment` for
// "comment on <owner/repo#n>: <body>". Notion's: `notion_comment` for "comment on notion page <url or id>: <comment>", which
// "insist on notion page <url or id>: <comment>" makes twice in one run, whatever the first answers, and
// `notion_update_page` for "set on notion page <url or id>: <properties as JSON>", and `notion_edit_content` for
// "edit notion page <url or id>: <the other arguments as JSON>".
// The laptop tools: `read` for "read <path>", `list_files` for "list <path>", `write` for "write <path>: <content>",
// `edit` for "edit <path>: <old> => <new>", and `bash` for "bash <command>" ("bash for <n> s: <command>" sets its timeout).
// With the scripted model the Second opinion is scripted too, whatever OTTO_SECOND_OPINION_MODEL says: it agrees with a
// write unless its arguments hold "[disagree]" (see SECOND_OPINION_MODEL). When the owner answers the Needs you of such a
// `write`, GitHub write or Notion write with "go ahead", the scripted model makes that same call again.
// With OTTO_MODEL `faux/blind` the scripted model can't take images. Any other takes them, and says what it saw.
// Memory recall and writes use the shared scripted memoryToolCalls.
import type { Models, MutableModels, TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { JsonObject } from "@earendil-works/pi-durable";
import { type AuditVerdict, type ModelRef, type Otto, parseModelRef } from "@otto/core";
import { BLIND_MODEL, ECHO_MODEL, echoModels, memoryToolCalls, SECOND_OPINION_MODEL } from "@otto/core/testing";
import { authorize, withCaller } from "../src/access.ts";
import { alarmTime, digestDue, resetDue } from "../src/expiry.ts";
import { CHORD, type Env, OttoObject } from "../src/object.ts";
import worker from "../src/worker.ts";

const FETCHES = "test:fetches";
const MODEL_CALLS = "test:model-calls";
const SECOND_OPINIONS = "test:second-opinions";
/** The verdicts that come from asking for a Second opinion, not from a hard limit or the owner. */
const OPINIONS: ReadonlySet<string> = new Set(["agreed", "disagreed", "unavailable"]);

/**
 * Keeps only the first request the model gets, what its context held when this instance first called it, and the
 * `latest` one.
 */
class FirstRequest extends Array<TranscriptContext> {
	latest: TranscriptContext | undefined;
	override push(...items: TranscriptContext[]): number {
		this.latest = items.at(-1) ?? this.latest;
		return this.length === 0 ? super.push(...items.slice(0, 1)) : this.length;
	}
}

/** A request's transcript as text, prompt sections (system messages) left out: the lines and turns the model sees. */
const transcriptOf = (request: TranscriptContext | undefined) =>
	(request?.messages ?? [])
		.filter((message) => message.role !== "system")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => ("text" in part ? part.text : "")).join(""),
		);
/** The longest message logged as it is, in bytes or characters: each may take 3 bytes there, and a row takes 2 MB. */
const MAX_LOGGED = 500_000;
const HOLD_ALARM = "test:hold-alarm";
const CLOCK_OFFSET = "test:clock-offset";
const HARNESS_CLOCK_OFFSET = "test:harness-clock-offset";
const HOLD_LAPTOP = "test:hold-laptop";
const DELAY_RESULTS = "test:delay-results";
const DELAYED = Symbol("delayed results");
/** More than the audit records read at once for `/debug`'s `lastVerdict`. */
const LIMIT_BREAKS = 55;
const stateWrite = { tool: "write", args: { path: ".factory/db/state.sqlite", content: "gone" } };
const EDIT_LINE = /^edit (\S+): (.+) => (.+)$/s;
const WRITE_LINE = /^write (\S+): (.+)$/s;
const BASH_LINE = /^bash (?:for (\d+) s: )?(.+)$/s;
/** What Otto is told once the owner says go ahead with a call of `tool` the gate sent them, with the whole call. */
const goAheadLine = (tool: string) =>
	new RegExp(
		`^The owner answered Needs you \\S+\\.\\n.*^The call this lets through, once, with exactly these arguments: ${tool} ([^\\n]*)$`,
		"ms",
	);
/** The same call again. */
const goAheadCall = (tool: string) => ({
	line: goAheadLine(tool),
	tool,
	args: (line: string): JsonObject => JSON.parse(goAheadLine(tool).exec(line)?.[1] ?? "{}"),
});
const JUDGED_RETRY = /^A judgment event from the factory on ticket (\S+): [\s\S]*\[retry\]/;
const FILE_LINE = /^file (\S+)(?: \[([^\]]+)\])?: (.+?) \/ (.+)$/s;
const UPDATE_LINE = /^update (\S+#\d+): (\{.+\})$/s;
const COMMENT_LINE = /^comment on (\S+#\d+): (.+)$/s;
const NOTION_COMMENT_LINE = /^(?:comment|insist) on notion page (\S+): (.+)$/s;
const notionCommentOf = (line: string) => {
	const [, page = "", comment = ""] = NOTION_COMMENT_LINE.exec(line) ?? [];
	// "(nothing)": a model that leaves the comment out.
	return { page, comment: comment === "(nothing)" ? "" : comment };
};
const NOTION_UPDATE_LINE = /^set on notion page (\S+): (\{.+\})$/s;
const NOTION_EDIT_LINE = /^edit notion page (\S+): (\{.+\})$/s;
const RUN_LINE = /^run (?:within (\d+) min: )?(.+)$/s;

export class TestOtto extends OttoObject {
	/** Makes the table `/debug`'s `received` is logged in. */
	constructor(...args: ConstructorParameters<typeof OttoObject>) {
		super(...args);
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS test_received (id INTEGER PRIMARY KEY, frame TEXT NOT NULL)");
	}

	/** Changes whenever the object starts again: after eviction, or after hibernating. */
	readonly instance = crypto.randomUUID().slice(0, 8);
	/** The scripted model's requests, counted in storage: a count in memory would start again when the object hibernates. */
	readonly #modelCalls = ((kv) => ({
		get count() {
			return kv.get<number>(MODEL_CALLS) ?? 0;
		},
		set count(calls: number) {
			kv.put(MODEL_CALLS, calls);
		},
	}))(this.ctx.storage.kv);
	/** The model's first and latest requests since this instance started. */
	readonly #firstRequest = new FirstRequest();

	/** The scripted Second opinion, beside the scripted model. */
	protected override secondOpinion(): ModelRef {
		const scripted = parseModelRef(this.env.OTTO_MODEL).provider === ECHO_MODEL.provider;
		return scripted ? SECOND_OPINION_MODEL : super.secondOpinion();
	}

	/** The scripted or the real models, with each request to the Second opinion's counted in storage, as `#modelCalls` is. */
	protected override async models(): Promise<Models> {
		const scripted = parseModelRef(this.env.OTTO_MODEL).provider === ECHO_MODEL.provider;
		const models = (scripted ? this.#scriptedModels() : await super.models()) as MutableModels;
		const { provider: id, modelId } = this.secondOpinion();
		const provider = models.getProvider(id);
		if (provider === undefined) throw new Error(`no provider ${id}`);
		const { kv } = this.ctx.storage;
		models.setProvider({
			...provider,
			// How the gate asks. A request without its key never gets here.
			streamSimple: (model, context, options) => {
				if (model.id === modelId) kv.put(SECOND_OPINIONS, (kv.get<number>(SECOND_OPINIONS) ?? 0) + 1);
				return provider.streamSimple(model, context, options);
			},
		});
		return models;
	}

	/** The last verdict of a Second opinion, however many calls were refused or let through without one since. */
	async #lastVerdict(): Promise<AuditVerdict | null> {
		let before: string | undefined;
		for (;;) {
			const records = await this.otto.auditRecords({ limit: 50, ...(before === undefined ? {} : { before }) });
			const found = records.find(({ verdict }) => OPINIONS.has(verdict.kind));
			if (found !== undefined) return found.verdict;
			before = records.at(-1)?.id;
			if (before === undefined) return null;
		}
	}

	#scriptedModels(): Models {
		return echoModels({
			slowMs: 4_000,
			tokensPerSecond: 10,
			calls: this.#modelCalls,
			requests: this.#firstRequest,
			// A judgment event on a ticket whose title holds "[no words]" fails with no text; "[retry]" makes a retry of
			// it, and "[look]" has words before and after a read.
			failLines: /^A judgment event from the factory on ticket [\s\S]*\[no words\]/,
			toolCalls: [
				{
					line: JUDGED_RETRY,
					tool: "factory_retry",
					args: (line) => ({ ticket: JUDGED_RETRY.exec(line)?.[1] ?? "", why: "It failed on a flaky test." }),
				},
				{
					line: /^A judgment event from the factory on ticket [\s\S]*\[look\]/,
					tool: "factory_status",
					preamble: "Let me check.",
				},
				{ line: /what's running/, tool: "factory_status" },
				{
					line: /^why is \S+ paused\?/,
					tool: "factory_ticket",
					args: (line) => ({ ticket: line.split(" ")[2] ?? "" }),
				},
				{ line: /^how is the factory doing\?/, tool: "factory_stats" },
				{
					// Words before the call, in the same turn, as a real model may write them.
					line: /^look up \S+ for me/,
					tool: "github_issue",
					preamble: "I'll look that up on GitHub.",
					args: (line) => ({ ref: line.split(" ")[2] ?? "" }),
				},
				{
					line: /^can \S+ merge\?/,
					tool: "github_pull_request",
					args: (line) => ({ ref: line.split(" ")[1] ?? "" }),
				},
				{
					line: /^find (.+) on github$/,
					tool: "github_search",
					args: (line) => ({ text: /^find (.+) on github$/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^what does notion page \S+ say\?/,
					tool: "notion_page",
					args: (line) => ({ page: line.split(" ")[4] ?? "" }),
				},
				{
					line: /^find (.+) in notion/,
					tool: "notion_search",
					args: (line) => ({ query: /^find (.+) in notion/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^what's in notion database (\S+)\?/,
					tool: "notion_database",
					args: (line) => ({ database: /^what's in notion database (\S+)\?/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^what does linear \S+ say\?/,
					tool: "linear_issue",
					args: (line) => ({ issue: line.split(" ")[3] ?? "" }),
				},
				{
					line: /^find project (.+) in linear$/,
					tool: "linear_project_search",
					args: (line) => ({ text: /^find project (.+) in linear$/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^find (.+) in linear$/,
					tool: "linear_search",
					args: (line) => ({ text: /^find (.+) in linear$/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^how is linear project (\S+)\?/,
					tool: "linear_project",
					args: (line) => ({ project: /^how is linear project (\S+)\?/.exec(line)?.[1] ?? "" }),
				},
				{
					line: /^what does \S+ say\?/,
					tool: "github_issue",
					args: (line) => ({ ref: line.split(" ")[2] ?? "" }),
				},
				{
					line: /^reply to \S+: /,
					tool: "factory_reply",
					args: (line) => {
						const [, ticket = "", answer = ""] = /^reply to (\S+): (.*)$/s.exec(line) ?? [];
						return { ticket, answer };
					},
				},
				{ line: /^retry \S+$/, tool: "factory_retry", args: (line) => ({ ticket: line.split(" ")[1] ?? "" }) },
				{ line: /^start \S+#\d+$/, tool: "factory_start", args: (line) => ({ ref: line.split(" ")[1] ?? "" }) },
				{
					line: RUN_LINE,
					tool: "laptop_run",
					args: (line): JsonObject => {
						const [, minutes, command = ""] = RUN_LINE.exec(line) ?? [];
						return minutes === undefined ? { command } : { command, deadline_minutes: Number(minutes) };
					},
				},
				{ line: /^read \S+$/, tool: "read", args: (line) => ({ path: line.slice("read ".length) }) },
				{ line: /^list \S+$/, tool: "list_files", args: (line) => ({ path: line.slice("list ".length) }) },
				{
					line: WRITE_LINE,
					tool: "write",
					args: (line) => {
						const [, path = "", content = ""] = WRITE_LINE.exec(line) ?? [];
						return { path, content };
					},
				},
				...[
					"write",
					"factory_retry",
					"github_create_issue",
					"github_update_issue",
					"github_comment",
					"notion_comment",
					"notion_update_page",
					"notion_edit_content",
				].map(goAheadCall),
				{
					line: FILE_LINE,
					tool: "github_create_issue",
					args: (line): JsonObject => {
						const [, repo = "", labels, title = "", body = ""] = FILE_LINE.exec(line) ?? [];
						return { repo, title, body, ...(labels === undefined ? {} : { labels: labels.split(",") }) };
					},
				},
				{
					line: UPDATE_LINE,
					tool: "github_update_issue",
					args: (line): JsonObject => {
						const [, ref = "", changes = "{}"] = UPDATE_LINE.exec(line) ?? [];
						return { ref, ...JSON.parse(changes) };
					},
				},
				{
					line: COMMENT_LINE,
					tool: "github_comment",
					args: (line) => {
						const [, ref = "", body = ""] = COMMENT_LINE.exec(line) ?? [];
						return { ref, body };
					},
				},
				{
					line: /^insist on notion page /,
					tool: "notion_comment",
					args: notionCommentOf,
					next: [{ tool: "notion_comment", args: notionCommentOf }],
				},
				{ line: NOTION_COMMENT_LINE, tool: "notion_comment", args: notionCommentOf },
				{
					line: NOTION_UPDATE_LINE,
					tool: "notion_update_page",
					args: (line): JsonObject => {
						const [, page = "", properties = "{}"] = NOTION_UPDATE_LINE.exec(line) ?? [];
						return { page, properties: JSON.parse(properties) };
					},
				},
				{
					line: NOTION_EDIT_LINE,
					tool: "notion_edit_content",
					args: (line): JsonObject => {
						const [, page = "", edit = "{}"] = NOTION_EDIT_LINE.exec(line) ?? [];
						return { page, ...JSON.parse(edit) };
					},
				},
				{
					// LIMIT_BREAKS writes, each refused by a hard limit; one per turn, as only the first turn is paced.
					line: /^break the hard limit over and over$/,
					...stateWrite,
					next: Array.from({ length: LIMIT_BREAKS - 1 }, () => stateWrite),
				},
				{
					line: EDIT_LINE,
					tool: "edit",
					args: (line) => {
						const [, path = "", oldText = "", newText = ""] = EDIT_LINE.exec(line) ?? [];
						return { path, edits: [{ oldText, newText }] };
					},
				},
				{
					line: BASH_LINE,
					tool: "bash",
					args: (line): JsonObject => {
						const [, seconds, command = ""] = BASH_LINE.exec(line) ?? [];
						return seconds === undefined ? { command } : { command, timeout: Number(seconds) };
					},
				},
				...memoryToolCalls,
				// "send me the digest <schedule>": the schedule in the tool's words.
				{
					line: /^send me the digest /,
					tool: "digest_schedule",
					args: (line) => ({ schedule: line.slice("send me the digest ".length) }),
				},
				// A Digest's run reads the Memory, then tries two proposals: one is recorded, the other refused.
				{
					line: /^Your Digest of /,
					tool: "memory_topic",
					args: { id: "t0" },
					next: [
						{ tool: "digest_propose", args: { proposal: "Raise the round limit to 5." } },
						{ tool: "digest_propose", args: { proposal: "Name the region in each ticket." } },
					],
				},
				// "unsure <topic>": Otto hands the owner a Needs you about it.
				{
					line: /^unsure /,
					tool: "ask_owner",
					args: (line) => {
						const topic = line.slice("unsure ".length);
						return {
							decision: `What to do about ${topic}?`,
							options: [`Merge ${topic}`, `Wait on ${topic}`],
							reasoning: `I lean to waiting on ${topic}: its tests are flaky.`,
						};
					},
				},
				// "weigh <decision>": the same, with a decision of any length and short options.
				{
					line: /^weigh /,
					tool: "ask_owner",
					args: (line) => ({
						decision: line.slice("weigh ".length),
						options: ["Merge", "Wait"],
						reasoning: "I lean to waiting.",
					}),
				},
				// An empty decision, which `ask_owner` takes, with a first option as wide as a phone.
				{
					line: /^ask with no decision$/,
					tool: "ask_owner",
					args: () => ({
						decision: "",
						options: ["Merge it once every one of its checks has passed", "Wait"],
						reasoning: "I lean to waiting.",
					}),
				},
			],
		});
	}

	/**
	 * Logs every message a socket sends, so a test can check what Otto received (none holds the factory token). Kept in
	 * storage: an idle object hibernates after about 10 s, and a log in memory would then read as nothing received. A
	 * message too large for a row there (an image said over Chord) is logged as its size.
	 */
	override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		const size = typeof raw === "string" ? raw.length : raw.byteLength;
		const text = () => (typeof raw === "string" ? raw : new TextDecoder().decode(raw));
		const frame = size > MAX_LOGGED ? `[a frame of ${size}]` : text();
		// Not a key said to Otto: a test looks for it in all that Otto stored, and this log isn't Otto's.
		const kept = frame.includes("PRIVATE KEY") ? "[a frame with a private key]" : frame;
		this.ctx.storage.sql.exec("INSERT INTO test_received (frame) VALUES (?)", kept);
		return super.webSocketMessage(ws, raw);
	}

	/** Every message received so far, oldest first. */
	#received(): string[] {
		return this.ctx.storage.sql
			.exec<{ frame: string }>("SELECT frame FROM test_received ORDER BY id")
			.toArray()
			.map(({ frame }) => frame);
	}

	/**
	 * Counts every request that reaches the object (kept in storage, so across hibernation), then serves it.
	 * `?acceptAfterMs=` waits before the real object takes the upgrade, so a login can end in between.
	 */
	override async fetch(request: Request): Promise<Response> {
		await this.ctx.storage.put(FETCHES, ((await this.ctx.storage.get<number>(FETCHES)) ?? 0) + 1);
		const wait = Number(new URL(request.url).searchParams.get("acceptAfterMs") ?? 0);
		if (wait > 0) await scheduler.wait(wait);
		return super.fetch(request);
	}

	/** While held, a firing alarm does nothing, so a test sees what the other guards do alone. Kept across hibernation. */
	override async alarm(): Promise<void> {
		if (await this.ctx.storage.get<boolean>(HOLD_ALARM)) return;
		return super.alarm();
	}

	/**
	 * The budget's clock, moved ahead by the test's offset (`/debug/clock`), so a test reaches 00:00 UTC without waiting a
	 * day. Kept across hibernation. Read synchronously: the budget asks for it inside its commits.
	 */
	protected override clockOffset(): number {
		return this.ctx.storage.kv.get<number>(CLOCK_OFFSET) ?? 0;
	}

	/**
	 * Set the budget's and the Digest's clock to `at`, and bring the alarm forward to that clock's next 00:00 UTC or
	 * Digest, as the object would on its next arming: on a clock just short of either it fires in moments.
	 */
	async setClock(at: number): Promise<{ instance: string; alarm: number | null; budgetDay: string | null }> {
		this.ctx.storage.kv.put(CLOCK_OFFSET, at - Date.now());
		const now = Date.now();
		const offset = this.clockOffset();
		const reset = resetDue(now, this.otto.nextReset(), offset);
		const end = alarmTime(reset, [digestDue(now, this.otto.nextDigest(), offset)]) ?? reset;
		const current = await this.ctx.storage.getAlarm();
		if (current === null || end < current) await this.ctx.storage.setAlarm(end);
		return {
			instance: this.instance,
			alarm: await this.ctx.storage.getAlarm(),
			budgetDay: await this.otto.budgetDay(),
		};
	}

	/**
	 * Start a fresh context for the model: the Conversation keeps its lines, but the model no longer sees them, so a
	 * later recall can only come from Memory.
	 */
	async resetContext(): Promise<{ instance: string }> {
		await this.otto.resetContext();
		return { instance: this.instance };
	}

	/**
	 * The Harness's clock, which parked calls' deadlines are on, moved ahead by the test's offset (`/debug/harness-clock`),
	 * so a test reaches a deadline without waiting minutes. Kept across hibernation and eviction.
	 */
	protected override harnessClockOffset(): number {
		return this.ctx.storage.kv.get<number>(HARNESS_CLOCK_OFFSET) ?? 0;
	}

	/** While held (`/debug/hold-laptop`), the laptop connection stays open after Otto goes idle, with no timer to close it. */
	protected override laptopIdleMs(): number | undefined {
		return this.ctx.storage.kv.get<boolean>(HOLD_LAPTOP) === true ? undefined : super.laptopIdleMs();
	}

	async holdLaptop(hold: boolean): Promise<void> {
		this.ctx.storage.kv.put(HOLD_LAPTOP, hold);
	}

	/**
	 * Move the Harness's clock `ms` further ahead, and arm the alarm for its wake-up on the moved clock, as it would have
	 * been armed had the clock always read so. Nothing runs here: a parked call's deadline brought near wakes it through
	 * the real alarm.
	 */
	async advanceHarnessClock(ms: number): Promise<{ instance: string; harnessNow: number; alarm: number | null }> {
		this.ctx.storage.kv.put(HARNESS_CLOCK_OFFSET, this.harnessClockOffset() + ms);
		await this.armHarnessWake();
		return { instance: this.instance, harnessNow: this.otto.harnessNow(), alarm: await this.ctx.storage.getAlarm() };
	}

	/**
	 * While set (`ms` > 0), each result the bridge sends is delivered to its parked call only `ms` later, past the check
	 * of the socket it came on: a test replaces that socket meanwhile. Kept across hibernation.
	 */
	async delayResults(ms: number): Promise<void> {
		this.ctx.storage.kv.put(DELAY_RESULTS, ms);
		const otto = this.otto as Otto & { [DELAYED]?: true };
		if (otto[DELAYED]) return;
		otto[DELAYED] = true;
		const deliver = otto.deliverRun.bind(otto);
		otto.deliverRun = async (requestId, result) => {
			const wait = this.ctx.storage.kv.get<number>(DELAY_RESULTS) ?? 0;
			if (wait > 0) await scheduler.wait(wait);
			return deliver(requestId, result);
		};
	}

	/** Hold the alarm back, or let it go (it runs again from the next time it is armed). */
	async holdAlarm(hold: boolean): Promise<void> {
		await this.ctx.storage.put(HOLD_ALARM, hold);
	}

	/** What the test checks. Asking wakes the object, so a test asks only once it has waited. */
	async debug() {
		return {
			instance: this.instance,
			alarm: await this.ctx.storage.getAlarm(),
			/** The budget's clock (see `/debug/clock`). */
			clock: Date.now() + this.clockOffset(),
			/** The UTC day the budget's stored ledger is on, read without starting a new one. */
			budgetDay: await this.otto.budgetDay(),
			/** When the next Digest is due, on the budget's clock; null with no schedule. */
			nextDigest: this.otto.nextDigest() ?? null,
			bridges: this.ctx.getWebSockets("bridge").length,
			/** How many times the model has started answering, across hibernation and restarts. */
			modelCalls: this.#modelCalls.count,
			/** How many requests the Second opinion, scripted or real, has had, across hibernation and restarts. */
			secondOpinions: this.ctx.storage.kv.get<number>(SECOND_OPINIONS) ?? 0,
			/** The last verdict of a Second opinion, scripted or real; null before one. */
			lastVerdict: await this.#lastVerdict(),
			/** The transcript of the model's first request since this instance started (empty before it): what it saw. */
			firstModelTranscript: transcriptOf(this.#firstRequest[0]),
			/** The model's latest request since this instance started: the prompt sections in effect, and its last message. */
			lastModelRequest: {
				sections: getCurrentSystemMessage(this.#firstRequest.latest?.messages ?? [])?.sections ?? {},
				message: transcriptOf(this.#firstRequest.latest).at(-1) ?? null,
			},
			/** How many requests have reached the object's `fetch`. */
			fetches: (await this.ctx.storage.get<number>(FETCHES)) ?? 0,
			/** Each open socket's tags and caller, read back from the runtime (so after hibernation too). */
			sockets: this.ctx
				.getWebSockets()
				.map((ws) => ({ tags: this.ctx.getTags(ws), caller: this.callerOf(ws) ?? null })),
			/**
			 * The same, open ones only. A socket the object closed stays listed, closing, until the peer answers the close,
			 * which a busy client can take a while to do.
			 */
			openSockets: this.ctx
				.getWebSockets()
				.filter((ws) => ws.readyState === WebSocket.OPEN)
				.map((ws) => ({ tags: this.ctx.getTags(ws), caller: this.callerOf(ws) ?? null })),
			/** How many Chord links (`otto tui`) are open. */
			chords: this.ctx.getWebSockets(CHORD).length,
			/** Every message a socket sent the object, across hibernation and restarts. */
			received: this.#received(),
			/** The requests parked calls wait on: ID, action, deadline (Harness clock), and whether each may have been sent. */
			parked: await this.otto.parkedRuns(),
			/** The Harness's clock (see `/debug/harness-clock`). */
			harnessNow: this.otto.harnessNow(),
			/** When the Harness next needs a running process: `active` while work runs, `at` its earliest sleep. */
			harnessWake: this.otto.wake(),
		};
	}
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const { pathname } = url;
		const otto = () => env.OTTO.get(env.OTTO.idFromName("otto")) as unknown as DurableObjectStub<TestOtto>;
		if (pathname === "/debug") return Response.json(await otto().debug());
		if (pathname === "/debug/hold-alarm") {
			await otto().holdAlarm(url.searchParams.get("hold") === "true");
			return new Response(null, { status: 204 });
		}
		if (pathname === "/debug/hold-laptop") {
			await otto().holdLaptop(url.searchParams.get("hold") === "true");
			return new Response(null, { status: 204 });
		}
		// `?at=<epoch ms>`: the budget's clock reads that time now, and runs on from there.
		// The model's context starts fresh (pi-durable's reset), with the Conversation's lines kept.
		if (pathname === "/debug/reset-context") return Response.json(await otto().resetContext());
		// `?ms=<n>`: the Harness's clock (parked calls' deadlines) jumps n ms further ahead; the alarm is armed for it.
		if (pathname === "/debug/harness-clock") {
			return Response.json(await otto().advanceHarnessClock(Number(url.searchParams.get("ms"))));
		}
		// `?ms=<n>`: each bridge result is delivered n ms after it comes (0 stops it).
		if (pathname === "/debug/delay-results") {
			await otto().delayResults(Number(url.searchParams.get("ms")));
			return new Response(null, { status: 204 });
		}
		if (pathname === "/debug/clock") return Response.json(await otto().setClock(Number(url.searchParams.get("at"))));
		// A raw owner socket, no Chord link (the phone's is `/chord`): this verifies an owner's Access login the way the
		// Worker does and hands the upgrade to the real object, so a test can hold an owner socket next to the bridge's.
		if (pathname === "/test/owner") {
			const who = await authorize(request, env);
			if (!who.ok) return new Response(`${who.message}\n`, { status: who.status });
			if (who.caller.role !== "owner") return new Response("owner only\n", { status: 403 });
			return env.OTTO.get(env.OTTO.idFromName("otto")).fetch(withCaller(request, who.caller));
		}
		// The deployed Worker refuses the scripted model. Its check gets the default model instead; the object
		// reads its own env, so it still answers with the scripted one.
		const scripted = [ECHO_MODEL, BLIND_MODEL].some((model) => env.OTTO_MODEL === `${model.provider}/${model.modelId}`);
		return worker.fetch(
			request,
			scripted ? { ...env, OTTO_MODEL: undefined, OTTO_SECOND_OPINION_MODEL: undefined } : env,
		);
	},
} satisfies ExportedHandler<Env>;
