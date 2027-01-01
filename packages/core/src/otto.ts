import { type Host, PluginError } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type Cursor,
	createRegistry,
	defineExtension,
	type EntryId,
	Harness,
	hook,
	type Report,
	type Storage,
	type SubmissionId,
	ToolTask,
	type Tx,
	UsageDoc,
	type UsageState,
	type Wake,
} from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
	type AuditCommand,
	type AuditRecord,
	auditCommand,
	auditRecord,
	auditRecords,
	auditReply,
	settled,
} from "./audit.ts";
import {
	AWARENESS_ENTRY,
	Awareness,
	type AwarenessEntryData,
	type AwarenessValue,
	awarenessRequestId,
	judgmentFooter,
	seeJudgment,
	seeView,
	ToldLines,
	type TrackedItem,
	unrecorded,
	updateText,
} from "./awareness.ts";
import {
	BUDGET_NOTICE_ENTRY,
	Budget,
	type BudgetCommand,
	type BudgetNoticeData,
	type BudgetValue,
	budgetCommand,
	budgetNotice,
	budgetSetText,
	budgetText,
	budgetUsage,
	DEFAULT_DAILY_BUDGET_TOKENS,
	dayEndOf,
	OWNER_COMMAND_ENTRY,
	type OwnerCommandData,
	ownerCommandOf,
	reached,
	rebase,
	spentToday,
	totalTokens,
	utcDay,
} from "./budget.ts";
import {
	applyCharacter,
	type CharacterCommand,
	CharacterDoc,
	type CharacterValue,
	changeCharacter,
	characterCommand,
	nameIn,
	readCharacter,
} from "./character.ts";
import { type CharacterChange, type CharacterOutcome, type CharacterRead, DEFAULT_NAME } from "./character-contract.ts";
import {
	type AnswerOutcome,
	type AnswerRequest,
	type Dismissal,
	type DismissRequest,
	type ImageOutcome,
	type ImageRead,
	type ImageRequest,
	type NeedsYouStatus,
	needsYouText,
	type OttoPrincipal,
} from "./conversation.ts";
import {
	applyDigest,
	composeDigest,
	DIGEST_ENTRY,
	Digest,
	type DigestCommand,
	type DigestEntryData,
	type DigestValue,
	digestCommand,
	digestEntryOf,
	digestExtension,
	digestPrompt,
	digestPush,
	digestRequestId,
	digestRunRequestId,
	digestStats,
	endedWith,
	judgmentsIn,
	NO_PROPOSAL_TODAY,
	nextDigestTime,
	readActivity,
	readExplanations,
} from "./digest.ts";
import { ottoExtension } from "./extension.ts";
import { type FactoryReads, factoryExtension, NO_BRIDGE } from "./factory.ts";
import { FACTORY_USAGE, type FactoryCommand, factoryCommand, factoryText } from "./factory-view.ts";
import { createGate, type Gate, type GateOptions, gateNeedsYouOf } from "./gate.ts";
import { type GitHubReads, githubExtension, NO_GITHUB } from "./github.ts";
import { githubWritesExtension } from "./github-writes.ts";
import {
	cannotSee,
	IMAGE_ENTRY,
	type ImageEntryData,
	ImageOutcomeDoc,
	type ImageRefusal,
	type PreparedImage,
	prepareImage,
	storedImageOf,
} from "./image.ts";
import {
	DIGEST_RUN_ENTRY,
	HELD_JUDGMENT_ENTRY,
	type HeldJudgmentEntryData,
	isInputEntry,
	JUDGMENT_ENTRY,
	type JudgmentEntryData,
	judgmentHeadline,
	judgmentPrompt,
	judgmentRequestId,
} from "./judgment.ts";
import { type LaptopEnv, type LaptopPort, laptopEnv, laptopExtension, NO_LAPTOP } from "./laptop.ts";
import { type LinearReads, linearExtension, NO_LINEAR } from "./linear.ts";
import {
	DEFAULT_MEMORY_TOPIC_SIZE,
	type MemoryCommand,
	memoryCommand,
	memoryExtension,
	memoryReply,
	memorySectionTokens,
} from "./memory.ts";
import type { ModelRef } from "./model.ts";
import {
	type AnswerResult,
	answerNeedsYou,
	answerText,
	checkAnswer,
	dismissNeedsYou,
	dismissText,
	markChecked,
	NeedsYou,
	type NeedsYouCommand,
	type NeedsYouItem,
	type NeedsYouValue,
	needsYouCommand,
	needsYouExtension,
	needsYouListText,
	needsYouRequestId,
	needsYouUsage,
	openNeedsYou,
	outcomeOf,
	pendingWaiters,
	statusesOf,
	takeAnswer,
	uncheckedResumes,
	wakeWaiter,
	whichText,
} from "./needs-you.ts";
import { NO_NOTION, type NotionReads, notionExtension } from "./notion.ts";
import { notionWritesExtension } from "./notion-writes.ts";
import {
	type BridgeRuns,
	deliverResult,
	isPending,
	NO_RUNS,
	Parked,
	type ParkedValue,
	parkedExtension,
	type Resends,
	retractResends,
	sentBefore,
	takeResends,
} from "./parked.ts";
import { plainReply } from "./plain-reply.ts";
import {
	type AckOutcome,
	type CancelMessage,
	type FactoryView,
	type JudgmentEvent,
	newSayId,
	type ReadResult,
	type RunMessage,
	type RunResult,
	type SayId,
	type SayOutcome,
} from "./protocol.ts";
import {
	checkSubscription,
	keepVapidKeys,
	PushDoc,
	type PushMessage,
	type PushPort,
	PushRefused,
	type PushValue,
	pushExtension,
	pushToOwner,
	subscribe,
} from "./push.ts";
import { mapStrings, scrub, secretTail } from "./remote.ts";
import { scrubbedModels } from "./scrubbed-models.ts";
import { Reach, type ServeOptions, serveConversation } from "./serve.ts";
import {
	keepView,
	labelled,
	type ReadSource,
	readSources,
	Snapshot,
	type SnapshotValue,
	withTicket,
} from "./snapshot.ts";
import { generateVapidKeys } from "./webpush.ts";

const context = BACKGROUND_CONTEXT;

/** The confirmation push the `Push` contract's `test` sends, titled with Otto's name. */
const confirmationPush = (name: string): PushMessage => ({
	title: name,
	body: "Notifications are on: Otto will tell you here when it needs you.",
	url: "/",
	tag: "otto-test",
});

/** A line Otto answers itself, without the model. */
type OwnerCommand =
	| { kind: "audit"; command: AuditCommand }
	| { kind: "budget"; command: BudgetCommand }
	| { kind: "character"; command: CharacterCommand }
	| { kind: "digest"; command: DigestCommand }
	| { kind: "factory"; command: FactoryCommand }
	| { kind: "memory"; command: MemoryCommand }
	/**
	 * `which`: a plain reply that could be meant for more than one Needs you or option (see `plainReply`). An answer with
	 * its `line` was read from a plain reply, and is taken only if that line is still plain when it is recorded.
	 */
	| {
			kind: "needs";
			command: NeedsYouCommand | { kind: "answer"; id: string; answer: string; line: string } | { kind: "which" };
	  };

function ownerCommand(text: string): OwnerCommand | undefined {
	const audit = auditCommand(text);
	if (audit !== undefined) return { kind: "audit", command: audit };
	const budget = budgetCommand(text);
	if (budget !== undefined) return { kind: "budget", command: budget };
	const character = characterCommand(text);
	if (character !== undefined) return { kind: "character", command: character };
	const digest = digestCommand(text);
	if (digest !== undefined) return { kind: "digest", command: digest };
	const factory = factoryCommand(text);
	if (factory !== undefined) return { kind: "factory", command: factory };
	const memory = memoryCommand(text);
	if (memory !== undefined) return { kind: "memory", command: memory };
	const needs = needsYouCommand(text);
	return needs === undefined ? undefined : { kind: "needs", command: needs };
}

/** Today's spend against the budget, as of one commit. */
type Spend = { day: string; spent: number; limit: number; budget: BudgetValue };

export type OttoOptions = {
	readonly storage: Storage;
	readonly models: Models;
	readonly model: ModelRef;
	/**
	 * The model that gives a Second opinion on each write before it runs (see `gate.ts`): one of `models`, other than
	 * `model`. Without one, every write goes to the owner as a Needs you.
	 */
	readonly secondOpinion?: ModelRef;
	/**
	 * Keep the host's own wake-up (a Durable Object's alarm) in step with what the Harness needs. Otto calls it whenever
	 * that changes, and with `active: true` before anything that can start work. It must not throw for the first kind:
	 * a host whose wake-up failed resets itself.
	 */
	readonly wakeHost: (wake: Wake) => Promise<void>;
	readonly onReport?: (report: Report) => void;
	/** Where Otto's factory read tools read (the bridge's link, in a host). Without one, every read fails at once. */
	readonly factory?: FactoryReads;
	/**
	 * Where Otto's GitHub read tools read (`githubClient`, on the host's `fetch`), and its write tools write, which it has
	 * only as a GitHub App. Without one, every read answers that no GitHub credential is set.
	 */
	readonly github?: GitHubReads;
	/**
	 * Where Otto's Notion read tools read (`notionClient`, on the host's `fetch`), and its write tools write, which it has
	 * only with a token. Without one, every read answers that no Notion token is set.
	 */
	readonly notion?: NotionReads;
	/**
	 * Where Otto's Linear read tools read (`linearClient`, on the host's `fetch` and token store). Without one, every read
	 * answers that Linear isn't connected.
	 */
	readonly linear?: LinearReads;
	/**
	 * How Otto pushes to the owner's phone (the host's `fetch`, and the VAPID contact). Without one, a push does nothing:
	 * subscriptions are still kept, and no request is made.
	 */
	readonly push?: PushPort;
	/**
	 * Where Otto's parked calls (`factory_reply`, `factory_retry`, `factory_start`, `laptop_run`) go: the bridge's link,
	 * in a host. Without one, nothing is ever sent, and each call says at its deadline that it did not run.
	 */
	readonly runs?: BridgeRuns;
	/**
	 * Where Otto's laptop tools (`read`, `write`, `edit`, `bash`, `list_files`) reach the owner's project: the bridge's
	 * link, in a host. Without one, each call fails at once.
	 */
	readonly laptop?: LaptopPort;
	/**
	 * How Otto fits the images the owner says to it (pi-images, for the host's runtime). Without one, saying an image
	 * rejects.
	 */
	readonly images?: ImageProcessor;
	/** How long the laptop connection stays open once Otto is idle, read each time it is; default 5 s, undefined: for good. */
	readonly laptopIdleMs?: () => number | undefined;
	/**
	 * The Harness clock, epoch milliseconds; default `Date.now`. Parked calls' deadlines are on it, so every process
	 * that opens the same storage must use the same clock. Tests move it to reach a deadline without waiting.
	 */
	readonly harnessNow?: () => number;
	/** The daily budget in tokens until the owner sets one with `/budget <n>`; default 2,000,000. */
	readonly dailyBudgetTokens?: number;
	/** The clock the budget's UTC day and the Digest's times are read from, epoch milliseconds; default `Date.now`. */
	readonly now?: () => number;
	/** How many entries a Memory Topic holds, N; default 12. Facts' times are read from `now`. */
	readonly memoryTopicSize?: number;
};

/** What an unanswered line's outcome says beyond its reason, as text. */
const detailText = (detail: unknown): string | undefined =>
	detail === undefined || typeof detail === "string" ? detail : JSON.stringify(detail);

/**
 * What a Notion token looks like: `ntn_`, or `secret_` for one made before September 2024. Anything else set as one is
 * looked for only in what the Notion tools return: it may be a name (`attention`, `linear_project_search`) or an ID that
 * the other tools, and the calls to them, need as it is.
 */
const NOTION_TOKEN = /^(ntn|secret)_\S{8,}$/;

/** What takes the credentials Otto holds, GitHub's and Notion's, out of a text. */
function credentialsOf(options: OttoOptions) {
	const github = options.github ?? NO_GITHUB;
	// Without the space a pasted one may have around it.
	const token = (options.notion ?? NO_NOTION).secret.trim();
	const secret = NOTION_TOKEN.test(token) ? token : "";
	return {
		/** Whether there is none to look for. */
		none: options.github === undefined && secret === "",
		scrub: (text: string) => scrub(github.scrub(text), secret),
		/** The same for a text still being written, or cut off (see `GitHubReads`). */
		scrubPartial: (text: string) => {
			const scrubbed = scrub(github.scrubPartial(text), secret);
			return scrubbed.slice(0, secretTail(scrubbed, secret));
		},
	};
}

/** Where the factory is read, with no credential of Otto's in what it answers: none is stored, nor told to a model. */
function factoryOf(options: OttoOptions): FactoryReads {
	const factory = options.factory ?? NO_BRIDGE;
	const { scrub } = credentialsOf(options);
	return {
		read: async (name, params) => mapStrings(await factory.read(name, params), scrub) as ReadResult,
	};
}

/**
 * Takes the credentials Otto holds out of every tool's result before it is stored, whichever service or Snapshot its
 * text came from.
 */
const scrubbedResults = (clean: (text: string) => string) =>
	defineExtension({
		name: "credentials",
		hooks: [
			hook(ToolTask, {
				afterTool: (_call, result) => {
					const { output, details, structuredOutput, diagnostics } = result;
					const held = output?.some((item) => item.type === "text" && clean(item.text) !== item.text);
					return {
						...result,
						// Replaced only when it held one: the Harness says an output was cut short only while it is the same.
						...(output !== undefined && held
							? { output: output.map((item) => (item.type === "text" ? { ...item, text: clean(item.text) } : item)) }
							: {}),
						...(details === undefined ? {} : { details: mapStrings(details, clean) as typeof details }),
						...(structuredOutput === undefined
							? {}
							: { structuredOutput: mapStrings(structuredOutput, clean) as typeof structuredOutput }),
						...(diagnostics === undefined
							? {}
							: { diagnostics: diagnostics.map((item) => ({ ...item, message: clean(item.message) })) }),
					};
				},
			}),
		],
	});

/** Otto over one Harness: the Conversation with its owner. */
export class Otto {
	readonly #harness: Harness;
	readonly #laptop: LaptopEnv;
	readonly #gate: Gate;
	readonly #wakeHost: (wake: Wake) => Promise<void>;
	readonly #root: Conversation;
	readonly #dailyBudget: number;
	readonly #now: () => number;
	readonly #harnessNow: () => number;
	readonly #memoryTopicSize: number;
	readonly #push: PushPort | undefined;
	readonly #factory: FactoryReads;
	readonly #models: Models;
	readonly #model: ModelRef;
	readonly #images: ImageProcessor | undefined;
	/** Takes a GitHub credential, or the Notion token, out of what the owner says, before any of it is kept. */
	readonly #scrub: (text: string) => string;
	/** When the next Digest is due, as last committed; null with no schedule. */
	#digestDue: number | null = null;
	/** The Digest being gathered and posted: a second alarm meanwhile waits for it. */
	#digesting: Promise<void> | undefined;
	/** The UTC day the budget's ledger is on, as this process last read or rebased it; null before the first check. */
	#budgetDay: string | null = null;
	/** How the factory can be reached, as the host last said. */
	readonly #reach = new Reach();
	/**
	 * Calls between arming the host's wake-up and committing what they start (a line, a judgment event, an answer): the
	 * Harness's own wake-up doesn't show them yet, so nothing may set the host's wake-up back while one is in flight.
	 */
	#admitting = 0;
	/** Whether a wake-up was held back while calls were in flight: the Harness's is sent once the last one ends. */
	#restore = false;

	private constructor(harness: Harness, root: Conversation, options: OttoOptions, laptop: LaptopEnv, gate: Gate) {
		this.#harness = harness;
		this.#gate = gate;
		this.#laptop = laptop;
		this.#root = root;
		// Every wake-up the host gets also says whether Otto has work, which the laptop connection's idle close follows.
		this.#wakeHost = (wake) => {
			laptop.working(wake.active);
			return options.wakeHost(wake);
		};
		this.#dailyBudget = options.dailyBudgetTokens ?? DEFAULT_DAILY_BUDGET_TOKENS;
		this.#now = options.now ?? Date.now;
		this.#harnessNow = options.harnessNow ?? Date.now;
		this.#memoryTopicSize = options.memoryTopicSize ?? DEFAULT_MEMORY_TOPIC_SIZE;
		this.#push = options.push;
		this.#factory = factoryOf(options);
		this.#models = options.models;
		this.#model = options.model;
		this.#images = options.images;
		this.#scrub = credentialsOf(options).scrub;
	}

	/**
	 * Open Otto on its storage, and continue what a lost process left: an unfinished run, due sleeps. The host's
	 * wake-up is armed before anything runs.
	 */
	static async open(options: OttoOptions): Promise<Otto> {
		const { model: own, secondOpinion } = options;
		if (secondOpinion?.provider === own.provider && secondOpinion.modelId === own.modelId) {
			throw new Error(
				`The Second opinion's model must differ from Otto's own; both are ${own.provider}/${own.modelId}.`,
			);
		}
		// The Harness tells the host about its wake-up from here; once Otto exists, through `#onWake`.
		// Until Otto has looked for answers stored and not delivered yet, which the Harness can't see (their waiters still
		// sleep), the host stays armed: a recovery wake-up is never replaced by an idle one while Otto starts.
		const wake: { to: (next: Wake) => void } = {
			to: (next) => void options.wakeHost({ ...next, active: true }).catch(() => {}),
		};
		const registry = createRegistry();
		registry.install(ottoExtension);
		registry.install(
			memoryExtension({
				...(options.memoryTopicSize === undefined ? {} : { topicSize: options.memoryTopicSize }),
				...(options.now === undefined ? {} : { now: options.now }),
			}),
		);
		registry.install(
			digestExtension({
				...(options.memoryTopicSize === undefined ? {} : { memoryTopicSize: options.memoryTopicSize }),
				...(options.now === undefined ? {} : { now: options.now }),
			}),
		);
		registry.install(factoryExtension(factoryOf(options)));
		registry.install(githubExtension(options.github ?? NO_GITHUB));
		registry.install(needsYouExtension);
		registry.install(notionExtension(options.notion ?? NO_NOTION));
		registry.install(linearExtension(options.linear ?? NO_LINEAR));
		registry.install(pushExtension(options.push));
		const credentials = credentialsOf(options);
		// The gate uses these only while a tool is called, and none is before Otto exists.
		const late: Pick<GateOptions, "mayAsk" | "commit"> = {
			mayAsk: async () => false,
			commit: async () => {
				throw new Error("Otto isn't open yet");
			},
		};
		const gate = createGate({
			...(secondOpinion === undefined ? {} : { secondOpinion }),
			project: () => (options.laptop ?? NO_LAPTOP).project(),
			factory: factoryOf(options),
			runs: options.runs ?? NO_RUNS,
			mayAsk: () => late.mayAsk(),
			commit: (change) => late.commit(change),
			scrub: credentials.scrub,
		});
		registry.install(gate.extension);
		// Only as a GitHub App: with a token, or with nothing set, Otto has no GitHub write tool to propose.
		if (options.github?.writes !== undefined) registry.install(githubWritesExtension(options.github, gate));
		// Only with a token, for the same reason.
		if (options.notion?.writes !== undefined) registry.install(notionWritesExtension(options.notion, gate));
		registry.install(parkedExtension(options.runs ?? NO_RUNS, gate));
		const laptop = laptopEnv(options.laptop ?? NO_LAPTOP, options.laptopIdleMs);
		registry.install(laptopExtension(laptop, gate, credentials));
		// Last, so it has the result every other hook left.
		if (!credentials.none) registry.install(scrubbedResults(credentials.scrub));
		const harness = await Harness.open(
			options.storage,
			{
				models: credentials.none ? options.models : scrubbedModels(options.models, credentials),
				registry,
				env: laptop.env,
				// What waits behind a run that fails (a judgment event Otto already acknowledged, say) runs next, as after an
				// answer: nothing else would start it, as the bridge no longer sends it.
				settings: { afterFailedRun: "continue" },
				onWake: (next) => wake.to(next),
				...(options.harnessNow === undefined ? {} : { now: options.harnessNow }),
				...(options.onReport ? { onReport: options.onReport } : {}),
			},
			context,
		);
		await options.wakeHost({ ...harness.wake(), active: true });
		const root = await harness.root(context, { agent: { model: options.model } });
		// The model is chosen when the Conversation starts; a changed setting moves it to the new one.
		const { model } = await root.agent(context);
		if (model?.provider !== options.model.provider || model.modelId !== options.model.modelId) {
			await root.configure({ model: options.model }, context);
		}
		const otto = new Otto(harness, root, options, laptop, gate);
		wake.to = (next) => otto.#onWake(next);
		late.mayAsk = () => otto.mayWorkUnprompted();
		late.commit = (change) => root.commit(change, context);
		await otto.#followDigest();
		// In flight until the stored answers are delivered: then the host gets the Harness's own wake-up.
		otto.#restore = true;
		await otto.#admission(async () => {
			// Today's spend counts from here when Otto has no day yet, or from now when its day is past.
			await otto.#startDay();
			harness.resume();
			// An `/answer` or `/dismiss` whose reply was stored before the last process stopped, and not delivered to its
			// waiter yet.
			await otto.#wakeWaiters();
			// Resumed runs a stopped process delivered, whose budget check it never ran.
			await otto.#checkResumes();
			// Digests posted whose proposal run a stopped process never admitted, or never saw end.
			await otto.#proposeForDigests();
		});
		return otto;
	}

	/** The tokens the Memory's root Topic (the `memory` section) puts before the model in each request, as committed. */
	async memorySectionTokens(): Promise<number> {
		return memorySectionTokens(this.#harness, this.#memoryTopicSize, context);
	}

	/** When the Harness next needs a running process. */
	wake(): Wake {
		return this.#harness.wake();
	}

	/** The host's wake-up fired: run what is due. */
	async resume(): Promise<void> {
		await this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			this.#harness.resume();
		});
		// An `/answer` or `/dismiss` recorded before this process stopped (or failed) and not delivered to its waiter yet.
		await this.#wakeWaiters();
		await this.#proposeForDigests();
	}

	/**
	 * Run `work`, which arms the host's wake-up and then commits what it starts, counted as in flight meanwhile. When the
	 * last one in flight ends and a wake-up was held back meanwhile (see `#onWake`), the host gets the Harness's own.
	 */
	async #admission<T>(work: () => Promise<T>): Promise<T> {
		this.#admitting += 1;
		try {
			return await work();
		} finally {
			this.#admitting -= 1;
			if (this.#admitting === 0 && this.#restore) {
				this.#restore = false;
				await this.#wakeHost(this.#harness.wake()).catch(() => {});
			}
		}
	}

	/**
	 * The Harness's wake-up changed. While a call is in flight between arming the host and committing what it starts,
	 * the Harness can't see that work: an idle wake-up then would disarm it. The host stays active meanwhile (with the
	 * Harness's `at`), and gets the Harness's own wake-up once the last call ends.
	 */
	#onWake(wake: Wake): void {
		if (this.#admitting > 0 && !wake.active) {
			this.#restore = true;
			void this.#wakeHost({ ...wake, active: true }).catch(() => {});
			return;
		}
		void this.#wakeHost(wake).catch(() => {});
	}

	/**
	 * Say a line to Otto and wait for how it ends. `sayId` makes it idempotent: the same ID again, also after a restart,
	 * finds the same line and its answer instead of saying it twice.
	 */
	async say({ sayId, text: said }: { sayId: SayId; text: string }): Promise<SayOutcome> {
		const text = this.#scrub(said);
		const command = ownerCommand(text);
		const requestId = `say:${sayId}`;
		if (command !== undefined) {
			const answered = await this.#ownerCommand(command, text, requestId);
			if (answered !== undefined) return { kind: "answer", text: answered.reply };
		}
		const replied = await this.#plainReply(text, requestId);
		if (replied !== undefined) return { kind: "answer", text: replied.reply };
		const submission = await this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// A new UTC day starts its spend before this work spends anything.
			await this.#startDay();
			// Another copy of this say may have been answered as an owner command since: then the model doesn't get it.
			const id = await this.#root.commit(async (tx) => {
				if ((await tx.submissionByRequest(this.#root.id, requestId))?.type === "write") return undefined;
				return this.#root.admit(tx, { type: "input", content: text, requestId });
			}, context);
			if (id !== undefined) return this.#harness.submission(id, context);
			// Nothing started here: the host's wake-up goes back to what is due, unless an answer is still to be delivered.
			if ((await this.#pendingWaiters()).length === 0) this.#restore = true;
			return undefined;
		});
		if (submission === undefined) {
			const stored = await this.#plainReply(text, requestId);
			if (stored === undefined) throw new Error("a say was stored without its reply");
			return { kind: "answer", text: stored.reply };
		}
		const settled = await submission.wait(context);
		// The answer may have crossed the budget: the notice goes in before the answer is returned.
		await this.#checkBudget();
		if (settled.status === "unanswered") {
			const detail = detailText(settled.detail);
			return { kind: "unanswered", reason: settled.reason, ...(detail === undefined ? {} : { detail }) };
		}
		if (settled.type !== "input") return { kind: "unanswered", reason: "not_input" };
		const { entry: first, answer: last } = settled;
		const entry = await this.#root.commit((tx) => tx.entry(last), context);
		const messages = (entry?.model ?? []).flatMap((message) => (message.role === "assistant" ? [message] : []));
		const answer = messages
			.flatMap((message) => message.content)
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
		// A read answered from the Snapshot labels the reply itself: the model may word it as it likes, but never as live.
		// Its age is as of the answer, as the TUI shows it.
		const at = messages[0]?.timestamp ?? Date.now();
		const labelledAnswer = answer === "" ? "" : labelled(answer, await this.#readSources(first, last), at);
		// A run the gate ended has no last words: what it asks the owner is its answer.
		const asked = messages.some((message) => message.stopReason === "toolUse") ? await this.#askedBy(last) : [];
		return { kind: "answer", text: [labelledAnswer, ...asked].filter((part) => part !== "").join("\n") };
	}

	/**
	 * Admit a judgment event to the Conversation, once: under a request ID built from its revision, so the same event sent
	 * again (a drop before the acknowledgment, a bridge restart) finds the same submission. It is placed as its own entry
	 * (no owner line), the model looks into it, and Otto's post about it starts with the ticket and what happened (see
	 * `serve.ts`). The judged ticket's details refresh the Snapshot when it is first admitted. Resolves once the event is
	 * stored, not once it is answered. Past the daily budget (`mayWorkUnprompted`) it is held: written as Otto's line with
	 * its headline and a note, under the same request ID, and nothing runs for it. One that tells nothing new (its state was
	 * reported, or is over), or that initiative keeps quiet, is only tracked (see `awareness.ts`): no line, no run.
	 */
	async judge(event: JudgmentEvent): Promise<void> {
		// The factory's text may hold a credential of Otto's: none is stored, nor told to a model.
		const scrubbed = mapStrings(event, this.#scrub) as JudgmentEvent;
		await this.#admission(() => this.#judge(scrubbed));
	}

	async #judge(event: JudgmentEvent): Promise<void> {
		// Armed ahead when it looks like the event will run; whether it does is decided at admission, below.
		let armed = await this.mayWorkUnprompted();
		if (armed) await this.#wakeHost({ ...this.#harness.wake(), active: true });
		const requestId = judgmentRequestId(event.revision);
		for (;;) {
			const outcome = await this.#root.commit(
				async (tx): Promise<{ again: true } | { quiet: true } | { id?: SubmissionId; held: boolean }> => {
					// Admitted already: the Snapshot isn't set back to what this older copy of the ticket says.
					if ((await tx.submissionByRequest(this.#root.id, requestId)) !== undefined) return { held: true };
					const awareness = (await tx.doc(Awareness)) as AwarenessValue;
					const { initiative } = (await tx.doc(CharacterDoc)) as CharacterValue;
					const now = Date.now();
					const snapshot = (await tx.doc(Snapshot)) as SnapshotValue;
					const seen = seeJudgment(awareness, event, initiative, snapshot.view?.data);
					const keep = async () => {
						keepTracked(awareness, seen.tracked);
						// As old as the bridge's read of it, never newer than now (the bridge's clock may run ahead), and never
						// over details read later.
						snapshot.tickets = withTicket(snapshot.tickets, { at: Math.min(event.readAt, now), data: event.data });
					};
					if (!seen.tell) {
						await keep();
						return { quiet: true };
					}
					// Hold or run, decided on the spend as of this commit: an answer that crossed the budget since the check
					// above is counted.
					const state = await this.#spendIn(tx);
					const held = reached(state.spent, state.limit);
					// The notice comes first, in a commit of its own (one admission per commit); then this one again.
					if (held && (await this.#notice(tx, state))) return { again: true };
					// Runnable, but the host's wake-up wasn't armed: nothing is admitted until it is, then this is decided again.
					if (!held && !armed) return { again: true };
					const footer = judgmentFooter(event, initiative);
					const data: JudgmentEntryData = {
						revision: event.revision,
						ticket: event.ticket,
						kind: event.kind,
						headline: judgmentHeadline(event),
						...(footer === "" ? {} : { footer }),
					};
					const id = await this.#root.admit(
						tx,
						held
							? {
									type: "write",
									requestId,
									entry: {
										kind: HELD_JUDGMENT_ENTRY,
										data: { ...data, at: this.#harnessNow() } satisfies HeldJudgmentEntryData,
									},
								}
							: { type: "input", content: judgmentPrompt(event), requestId, entry: { kind: JUDGMENT_ENTRY, data } },
					);
					await keep();
					return { id, held };
				},
				context,
			);
			if ("again" in outcome) {
				if (!armed) {
					await this.#wakeHost({ ...this.#harness.wake(), active: true });
					armed = true;
				}
				continue;
			}
			if ("quiet" in outcome) {
				// Nothing started here: the host's wake-up goes back to what is due.
				if (armed) this.#restore = true;
				return;
			}
			if (outcome.id !== undefined && !outcome.held) this.#checkAfter(outcome.id);
			return;
		}
	}

	/**
	 * Check the budget once a run's input is settled, in the background: a run can cross the budget, and the notice is
	 * posted when that is seen. A process that stops first leaves it to the next check.
	 */
	#checkAfter(id: SubmissionId): void {
		void (async () => {
			await (await this.#harness.submission(id, context))?.wait(context);
			await this.#checkBudget();
		})().catch(() => {});
	}

	/**
	 * Write a Factory view, as the bridge read it, into the Snapshot (see {@link keepView}), and tell the owner in one
	 * line what changed for them since (see `awareness.ts`). Decided, recorded and written in one commit, so a change is
	 * told once whatever stops or repeats. Nothing runs, past the daily budget or not: the host's wake-up isn't armed, so
	 * an idle Otto stays idle (and a Durable Object hibernates).
	 */
	async refreshView(read: FactoryView): Promise<void> {
		// As a judgment event's (see `judge`): the factory's text may hold a credential of Otto's.
		const view = mapStrings(read, this.#scrub) as FactoryView;
		await this.#root.commit(async (tx) => {
			const now = Date.now();
			// Older than the one kept: nothing in it is news.
			if (!keepView((await tx.doc(Snapshot)) as SnapshotValue, view, now)) return;
			const awareness = (await tx.doc(Awareness)) as AwarenessValue;
			const { initiative } = (await tx.doc(CharacterDoc)) as CharacterValue;
			const { tracked, changes } = seeView(awareness, view, initiative);
			keepTracked(awareness, tracked);
			await this.#findToldLines(tx);
			if (changes.length === 0) return;
			const requestId = awarenessRequestId(view.readAt, changes);
			if ((await tx.submissionByRequest(this.#root.id, requestId)) !== undefined) return;
			const text = updateText(changes, initiative);
			const data: AwarenessEntryData = { text, readAt: view.readAt, at: this.#harnessNow() };
			await this.#root.admit(tx, { type: "write", requestId, entry: { kind: AWARENESS_ENTRY, data } });
		}, context);
	}

	/** The bridge tried to read a Factory view and got none: the one kept stays, but isn't live until {@link refreshView} keeps a newer one. */
	async viewFailed(): Promise<void> {
		await this.#root.commit(async (tx) => {
			const snapshot = (await tx.doc(Snapshot)) as SnapshotValue;
			if (snapshot.viewFailed !== true) snapshot.viewFailed = true;
		}, context);
	}

	/**
	 * Say whether the factory can be reached now: a welcomed bridge is linked and it last said it reaches the factory. The
	 * host says so whenever that changes (a welcome, a report, a close, a replacement, a login's end) and when it starts;
	 * the holders of the `FactoryReach` and `FactoryActivity` contracts see it. In memory only: nothing is stored, nothing runs.
	 *
	 * `linked`: whether a welcomed bridge is linked at all (by default, when the factory can be reached). `since`: when the
	 * factory was first reachable without a break (Otto's clock; by default, when this first said so), which a host that
	 * restarts under a live link must give: a view from before it isn't taken for live.
	 */
	setFactoryReachable(
		reachable: boolean,
		{ linked = reachable, since = this.#reach.value.since ?? Date.now() }: { linked?: boolean; since?: number } = {},
	): void {
		this.#reach.set(reachable ? { linked, since } : { linked });
	}

	/**
	 * Find in the Conversation what Otto told of the items whose record doesn't say, as those kept before it did: the
	 * headline `FactoryActivity` serves, and whether Otto told of one it let go. Once for each: what is found, or that
	 * nothing is, is kept.
	 */
	async #findToldLines(tx: Tx): Promise<void> {
		const awareness = (await tx.doc(Awareness)) as AwarenessValue;
		const view = ((await tx.doc(Snapshot)) as SnapshotValue).view?.data;
		const isMissing = ({ reported, toldAs }: TrackedItem) => reported && toldAs === undefined;
		const lost = view === undefined ? [] : unrecorded(awareness, view);
		const missing = [...awareness.open, ...(awareness.evicted ?? [])].filter(isMissing);
		if (missing.length + lost.length === 0) return;
		const told = new ToldLines([...missing, ...lost], view);
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanEntries({ conversationId: this.#root.id, order: "descending" }, 100, cursor);
			for (const entry of page.items) told.read(entry);
			cursor = page.next;
		} while (cursor !== undefined && !told.done);
		const found = told.found();
		const withLine = (item: TrackedItem): TrackedItem =>
			isMissing(item) ? { ...item, ...(found.get(item.identity) ?? { toldAs: null }) } : item;
		const evicted = [
			...(awareness.evicted ?? []).map(withLine),
			...lost.map((item) => {
				const line = found.get(item.identity);
				return line === undefined ? item : { ...item, reported: true, ...line };
			}),
		];
		awareness.open = awareness.open.map(withLine);
		if (evicted.length > 0) awareness.evicted = evicted;
	}

	/** The Needs you texts of the calls the gate sent to the owner in the round of the turn `turn`, which ended its run. */
	async #askedBy(turn: EntryId): Promise<string[]> {
		return this.#root.commit(async (tx) => {
			const { items } = (await tx.doc(NeedsYou)) as NeedsYouValue;
			const asked: string[] = [];
			let cursor: Cursor | undefined;
			do {
				const page = await tx.scanEntries(
					{ conversationId: this.#root.id, minEntryId: turn, order: "ascending" },
					100,
					cursor,
				);
				for (const entry of page.items) {
					if (entry.id === turn) continue;
					// The round's results come right after its turn; another turn is another round's.
					if (entry.kind === "pi.assistant") return asked;
					const id = gateNeedsYouOf(entry);
					const item = items.find((known) => known.id === id);
					if (item !== undefined) asked.push(needsYouText(item));
				}
				cursor = page.next;
			} while (cursor !== undefined);
			return asked;
		}, context);
	}

	/** Where the read tools' results between `first` and `last` (one say's run) came from: live or the Snapshot. */
	async #readSources(first: EntryId, last: EntryId): Promise<ReadSource[]> {
		const sources: ReadSource[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await this.#root.commit(
				(tx) =>
					tx.scanEntries(
						{ conversationId: this.#root.id, minEntryId: first, maxEntryId: last, order: "ascending" },
						100,
						cursor,
					),
				context,
			);
			for (const entry of page.items) {
				// Another input (a judgment event, say) starts another run: only the reads after it count, as in `serve.ts`.
				if (entry.id !== first && isInputEntry(entry)) sources.length = 0;
				else sources.push(...readSources(entry));
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return sources;
	}

	/**
	 * A Chord host serving Otto's Conversation (`Conversation` in `./conversation.ts`): the host accepts Chord links. Its
	 * says go to the same root Conversation as `say`, behind a running answer. The same host serves `FactoryReach`
	 * (`./factory-reach.ts`): whether the factory can be reached (`setFactoryReachable`) and when the Snapshot was taken;
	 * `FactoryActivity` (`./factory-activity.ts`): the kept Factory view in groups, and what decides whether it is live;
	 * and `Character` (`./character-contract.ts`): Otto's name and the owner's settings.
	 */
	async serveConversation(options: Pick<ServeOptions, "onError">): Promise<Host<OttoPrincipal>> {
		// The Snapshot document exists from here on (its initial value, with no part yet), so it can be followed.
		await this.#root.commit(async (tx) => void (await tx.doc(Snapshot)), context);
		await this.#root.commit((tx) => this.#findToldLines(tx), context);
		await this.vapidPublicKey();
		return serveConversation(
			{
				harness: this.#harness,
				say: (text, waitForAnswer, ctx) => this.#sayOverChord(text, waitForAnswer, ctx),
				// As a say through the bridge, under a fresh say ID: its outcome is this submission's own answer.
				ask: (text) => this.say({ sayId: newSayId(), text }),
				answerNeedsYou: (request) => this.answerRequest(request),
				dismissNeedsYou: (request) => this.dismissRequest(request),
				needsYouStatus: (ids) => this.needsYouStatus(ids),
				sayImage: (request) => this.sayImage(request),
				readImage: (line) => this.readImage(line),
				onError: options.onError,
				reach: this.#reach,
				subscribe: async (subscription) => {
					try {
						await this.subscribe(subscription);
					} catch (error) {
						if (error instanceof PushRefused) throw new PluginError(error.code, error.message);
						throw error;
					}
				},
				keepsPush: (endpoint) => this.keepsPush(endpoint),
				testPush: async () => {
					const character = await this.#harness.snapshot(CharacterDoc, context);
					await this.push(confirmationPush(character?.name ?? DEFAULT_NAME));
				},
				characterSettings: () => this.characterSettings(),
				updateCharacter: (change) => this.updateCharacter(change),
			},
			context,
		);
	}

	/** Otto's Character as `/character` shows it, with what each Dial's bands mean. */
	async characterSettings(): Promise<CharacterRead> {
		return this.#root.commit((tx) => readCharacter(tx), context);
	}

	/**
	 * Change the Character settings `change` carries, as `/character` would, or none when one is refused. Without the model
	 * (so past the daily budget too) and without a line in the Conversation. The model's next request is told.
	 */
	async updateCharacter(change: CharacterChange): Promise<CharacterOutcome> {
		return this.#root.commit((tx) => changeCharacter(tx, change), context);
	}

	/**
	 * Otto's VAPID public key (base64url, the browser's `applicationServerKey`), made on first use and kept in Otto's
	 * storage, so it stays the same across restarts. Every subscription is bound to it.
	 */
	async vapidPublicKey(): Promise<string> {
		const kept = await this.#root.commit(
			async (tx) => ((await tx.doc(PushDoc)) as PushValue).vapid?.publicKey ?? null,
			context,
		);
		if (kept !== null) return kept;
		const candidate = await generateVapidKeys();
		// Another call may have kept one meanwhile: the first one kept wins.
		return (await this.#root.commit((tx) => keepVapidKeys(tx, candidate), context)).publicKey;
	}

	/**
	 * Keep the owner's push subscription (the browser's `PushSubscription.toJSON()`): one per endpoint. Throws
	 * `PushRefused` for an endpoint that isn't `https:` (unless the push port allows loopback `http:` for tests) or keys
	 * that aren't a subscription's.
	 */
	async subscribe(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<void> {
		const allowLoopbackHttp = this.#push?.allowLoopbackHttp === true;
		// Refused before any commit: a refused subscription leaves the kept ones as they are.
		await checkSubscription(subscription, allowLoopbackHttp);
		await this.#root.commit((tx) => subscribe(tx, subscription, { allowLoopbackHttp, now: this.#now() }), context);
	}

	/** Whether Otto keeps a push subscription at `endpoint` (one its push service said is gone is dropped). */
	async keepsPush(endpoint: string): Promise<boolean> {
		return this.#root.commit(
			async (tx) => ((await tx.doc(PushDoc)) as PushValue).subscriptions.some((kept) => kept.endpoint === endpoint),
			context,
		);
	}

	/**
	 * Push `message` to every kept subscription: stored as one send task per subscription before this resolves, so it is
	 * delivered even when the process stops right after (the next start sends it). It costs no model tokens: the daily
	 * budget doesn't gate it. Resolves to how many subscriptions it goes to. Code already in a commit uses
	 * `pushToOwner(tx, message)` instead.
	 */
	async push(message: PushMessage): Promise<number> {
		return this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			const count = await this.#root.commit((tx) => pushToOwner(tx, message), context);
			// Nothing to send: the host's wake-up goes back to what is due.
			if (count === 0) this.#restore = true;
			return count;
		});
	}

	async #sayOverChord(said: string, waitForAnswer: boolean, ctx: Context): Promise<void> {
		const text = this.#scrub(said);
		// Answered at once, in the Conversation: there is no answer to wait for.
		const command = ownerCommand(text);
		if (command !== undefined) {
			await this.#ownerCommand(command, text, undefined);
			return;
		}
		if ((await this.#plainReply(text, undefined)) !== undefined) return;
		const submission = await this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// A new UTC day starts its spend before this work spends anything.
			await this.#startDay();
			// No requestId: a Chord call is not resent, so each one is a new line (and never collides with `say:<sayId>`).
			return this.#root.submit({ type: "input", content: text }, ctx);
		});
		this.#checkAfter(submission.id);
		if (!waitForAnswer) return;
		const settled = await submission.wait(ctx);
		if (settled.status === "unanswered") {
			const detail = detailText(settled.detail);
			const why = detail === undefined ? settled.reason : `${settled.reason}: ${detail}`;
			throw new PluginError("unanswered", `Otto did not answer: ${why}`);
		}
	}

	/**
	 * Say one image to Otto, with or without a note, as one input the model gets with a fixed framing (`IMAGE_FRAMING`).
	 * Resolves once it is stored, not once it is answered, or to why Otto doesn't take it, with nothing stored. The note
	 * is never an owner command or the answer to a Needs you: the model gets it. The same `requestId` again, also after a
	 * restart, resolves to the first outcome, a refusal too, and says nothing new.
	 */
	async sayImage(request: ImageRequest): Promise<ImageOutcome> {
		const requestId = `image:${request.requestId}`;
		const first = await this.#harness.snapshot(ImageOutcomeDoc, requestId, context);
		if (first !== undefined) return first;
		const prepared = await this.#prepareImage(request);
		if ("result" in prepared) {
			// Another copy of this request may have been decided meanwhile: then its outcome stands.
			return this.#root.commit(async (tx) => ({ ...(await tx.doc(ImageOutcomeDoc, requestId, prepared)) }), context);
		}
		const { content, data } = prepared;
		const { outcome, id } = await this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// A new UTC day starts its spend before this work spends anything.
			await this.#startDay();
			const admitted = await this.#root.commit(async (tx) => {
				const outcome: ImageOutcome = { ...(await tx.doc(ImageOutcomeDoc, requestId, { result: "said" })) };
				const known = await tx.submissionByRequest(this.#root.id, requestId);
				if (outcome.result !== "said" || known !== undefined) return { outcome };
				const entry = { kind: IMAGE_ENTRY, data: { ...data, requestId: request.requestId } satisfies ImageEntryData };
				return { outcome, id: await this.#root.admit(tx, { type: "input", content, requestId, entry }) };
			}, context);
			// Another copy of this request was decided meanwhile: nothing started here (see `say`).
			if (admitted.id === undefined && (await this.#pendingWaiters()).length === 0) this.#restore = true;
			return admitted;
		});
		if (id !== undefined) this.#checkAfter(id);
		return outcome;
	}

	/** The input for an image the owner says, or why Otto doesn't take it. */
	async #prepareImage({ image, note: said = "" }: ImageRequest): Promise<PreparedImage | ImageRefusal> {
		const { provider, modelId } = this.#model;
		const model = this.#models.getModel(provider, modelId);
		const blind = cannotSee(model, `${provider}/${modelId}`);
		if (blind !== undefined) return blind;
		if (this.#images === undefined) throw new PluginError("images_unavailable", "This Otto can't take images.");
		const note = this.#scrub(said);
		return prepareImage(image, note.trim() === "" ? "" : note, model, this.#images);
	}

	/** The image that the line `line` of the Conversation carries, as it is stored. */
	async readImage(line: string): Promise<ImageRead> {
		if (!/^\d{1,15}$/.test(line)) return { result: "not_found" };
		const entry = await this.#root.commit((tx) => tx.entry(Number(line) as EntryId), context);
		const stored = entry?.conversationId === this.#root.id ? storedImageOf(entry) : undefined;
		return stored === undefined ? { result: "not_found" } : { result: "image", type: stored.type, image: stored.bytes };
	}

	/**
	 * Check the budget in a commit of its own: start today's when its day is past (see `rebase`), and, when today's
	 * spend is first seen at or over the budget, post the notice in the Conversation, once a UTC day. Resolves to whether
	 * the spend reached it.
	 */
	async #checkBudget(): Promise<boolean> {
		return this.#root.commit(async (tx) => {
			const state = await this.#spendIn(tx);
			if (!reached(state.spent, state.limit)) return false;
			await this.#notice(tx, state);
			return true;
		}, context);
	}

	/**
	 * Today's spend as of the commit `tx`, from the usage records it sees, after starting today's budget when its day is
	 * past (see `rebase`).
	 */
	async #spendIn(tx: Tx): Promise<Spend> {
		let total = 0;
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanConversations({}, 100, cursor);
			for (const { id } of page.items) total += totalTokens((await tx.doc(UsageDoc, id)) as UsageState);
			cursor = page.next;
		} while (cursor !== undefined);
		const day = utcDay(this.#now());
		const budget = (await tx.doc(Budget)) as BudgetValue;
		rebase(budget, day, total);
		// Only forward: a commit that read an older day (one in flight across midnight) doesn't set it back.
		if (budget.day !== null && (this.#budgetDay === null || budget.day > this.#budgetDay)) this.#budgetDay = budget.day;
		return { day, spent: spentToday(budget, total), limit: budget.limit ?? this.#dailyBudget, budget };
	}

	/**
	 * Post the budget notice in `tx` when the owner wasn't told today; whether it did. It admits, so it is the commit's
	 * only admission.
	 */
	async #notice(tx: Tx, { day, spent, limit, budget }: Spend): Promise<boolean> {
		if (budget.notified) return false;
		budget.notified = true;
		const data: BudgetNoticeData = { text: budgetNotice(day, spent, limit), at: this.#harnessNow() };
		await this.#root.admit(tx, { type: "write", entry: { kind: BUDGET_NOTICE_ENTRY, data } });
		return true;
	}

	/**
	 * Start today's budget when its day is past, so work about to start (an owner's line, a judgment event) counts toward
	 * the new day: the baseline is the total before it, not after. Posts the budget notice when spend reached it.
	 */
	async #startDay(): Promise<void> {
		await this.#checkBudget();
	}

	/**
	 * Whether Otto may start model work nobody asked for (a judgment event, a Digest's proposal, a Second opinion): only
	 * while today's spend is under the daily budget. The owner's own lines are answered either way. Checking it starts a
	 * new day when the old one is past, and posts the once-a-day notice when the spend first reached the budget.
	 */
	async mayWorkUnprompted(): Promise<boolean> {
		return !(await this.#checkBudget());
	}

	/**
	 * The host's reset is due (its alarm at 00:00 UTC, see `nextUtcMidnight`): start the new UTC day's budget when the
	 * old day is past, so today's spend counts from here, the notice may be posted again, and unprompted work runs again.
	 * A no-op on the same day. It runs no model and starts no Harness work, so it never arms the host's wake-up.
	 */
	async resetIfDue(): Promise<void> {
		await this.#checkBudget();
	}

	/**
	 * When the host must next call `resetIfDue`, on the budget's clock: the 00:00 UTC that ends the ledger's day. Until
	 * the ledger moves on, a midnight already past stays due (the host calls it at once), so no rollover is skipped.
	 */
	nextReset(): number {
		return this.#budgetDay === null ? this.#now() : dayEndOf(this.#budgetDay);
	}

	/**
	 * Keep `nextDigest()` in step with the stored schedule, whoever changes it (a `/digest` line, the tool, a post), and
	 * have the host arm its wake-up again then: the Harness doesn't know the Digest's time, so its wake-up stays as it is.
	 */
	async #followDigest(): Promise<void> {
		// The document exists from here on, so it can be followed.
		await this.#root.commit(async (tx) => void (await tx.doc(Digest)), context);
		const followed = await this.#harness.observeDoc(
			Digest,
			{
				advance: (call) => {
					if (call.kind !== "value" || call.value.dueAt === this.#digestDue) return;
					this.#digestDue = call.value.dueAt;
					// Not in the observer's call itself, which may not call the Harness.
					queueMicrotask(() => this.#onWake(this.#harness.wake()));
				},
				end: () => {},
			},
			context,
		);
		this.#digestDue = followed?.value.dueAt ?? null;
	}

	/**
	 * When the host must next call `digestIfDue`, on Otto's clock (`now`); undefined with no schedule. A time already
	 * past stays due until its Digest is posted, so none is skipped.
	 */
	nextDigest(): number | undefined {
		return this.#digestDue ?? undefined;
	}

	/**
	 * Post the Digest when its scheduled time has come (the host's alarm): what ran and what got stuck since the last one,
	 * read from the factory, or from the Snapshot when it can't be reached. A no-op before then. Several times missed make
	 * one Digest. Its facts need no model and are in the Conversation when this resolves. One with something in it then
	 * gets a proposal from the model, in a run like a judgment event's (`#proposeForDigests`), or, past the daily budget,
	 * a note that there is none. The host's wake-up is armed only for that run or a push.
	 */
	async digestIfDue(): Promise<void> {
		const due = this.#digestDue;
		if (due === null || this.#now() < due) return;
		this.#digesting ??= this.#digest(due).finally(() => {
			this.#digesting = undefined;
		});
		await this.#digesting;
	}

	async #digest(due: number): Promise<void> {
		// The period ends here, before the reads, and the next one starts here: what happens meanwhile, in the factory or in
		// the Conversation, is the next one's only.
		const period = await this.#root.commit(async (tx) => {
			const doc = (await tx.doc(Digest)) as DigestValue;
			if (doc.dueAt !== due || doc.since === null) return undefined;
			const end = { at: this.#now(), entry: (await tx.latestEntryId(this.#root.id)) ?? null };
			return { since: { ...doc.since }, end };
		}, context);
		if (period === undefined) return;
		const { since, end } = period;
		const activity = await readActivity(this.#factory, since.at, end.at);
		// One Snapshot for the reads and the text: details found in it now may be evicted from it before the post.
		const snapshot = ((await this.#harness.snapshot(Snapshot, context)) as SnapshotValue | undefined) ?? {
			status: null,
			stats: null,
			tickets: [],
		};
		const explanations = await readExplanations(this.#factory, activity, snapshot);
		/**
		 * Whether it started anything (a push, or a proposal's run, still to be admitted); `unarmed`, with nothing written,
		 * when it would and the host isn't armed; `again` when the budget notice took the commit.
		 */
		const post = (armed: boolean) =>
			this.#root.commit(async (tx): Promise<boolean | "unarmed" | "again"> => {
				const doc = (await tx.doc(Digest)) as DigestValue;
				// Changed or turned off during the read.
				if (doc.schedule === null || doc.dueAt !== due) return false;
				const requestId = digestRequestId(due);
				const next = nextDigestTime(doc.schedule, Math.max(this.#now(), due));
				// Posted already (the clock went back and the schedule was set again): on to the next time.
				if ((await tx.submissionByRequest(this.#root.id, requestId)) !== undefined) {
					doc.dueAt = next;
					return false;
				}
				const digest = composeDigest({
					from: since.at,
					to: end.at,
					zone: doc.schedule.zone,
					activity,
					judgments: await judgmentsIn(tx, since.entry, end.entry),
					snapshot,
					explanations,
					snapshotNow: this.#harnessNow(),
					name: await nameIn(tx),
				});
				const at = this.#harnessNow();
				let data: DigestEntryData = { text: digest.text, at };
				if (digest.push !== undefined) {
					// A proposal or none, decided on the spend as of this commit, as for a judgment event (`#judge`).
					const state = await this.#spendIn(tx);
					const held = reached(state.spent, state.limit);
					if (held && (await this.#notice(tx, state))) return "again";
					data = held
						? { text: endedWith(digest.text, NO_PROPOSAL_TODAY), at }
						: { text: digest.text, run: { due, stats: digestStats(activity) }, at };
				}
				const pushes = digest.push !== undefined && ((await tx.doc(PushDoc)) as PushValue).subscriptions.length > 0;
				const starts = pushes || data.run !== undefined;
				if (starts && !armed) return "unarmed";
				// The last time posted is stored with the post: after a restart, this time isn't due again.
				doc.since = end;
				doc.last = due;
				doc.dueAt = next;
				if (data.run !== undefined) doc.pending.push(due);
				await this.#root.admit(tx, { type: "write", requestId, entry: { kind: DIGEST_ENTRY, data } });
				if (digest.push !== undefined) await pushToOwner(tx, digestPush(digest.push, due));
				return starts;
			}, context);
		const posted = async (armed: boolean) => {
			for (;;) {
				const outcome = await post(armed);
				if (outcome !== "again") return outcome;
			}
		};
		if ((await posted(false)) !== "unarmed") return;
		await this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// Nothing started after all: the host's wake-up goes back to what is due.
			if ((await posted(true)) !== true) this.#restore = true;
			await this.#proposeForDigests();
		});
	}

	/** The Digests (by scheduled time) whose proposal run this process is starting or waiting on. */
	readonly #proposing = new Set<number>();

	/**
	 * Ask the model for the proposal of each Digest posted and still without its run's end, in a run of its own, and note
	 * when that run ends. The Digest is written first, at its time: an input would wait, unseen, behind a run under way,
	 * and a stop would take it back. It is kept in the document as pending with that post, so a process that stops before
	 * the admission, or before the run's end is noted, leaves it to the next one. One admission per scheduled time.
	 *
	 * One run at a time, oldest Digest first: the next is admitted only once the one before has ended. Only these runs
	 * record proposals, so the past proposals its input lists, read at its admission, are still all there are when the
	 * model gets it, however long it waits behind the owner's lines.
	 */
	async #proposeForDigests(): Promise<void> {
		for (;;) {
			const due = await this.#root.commit(
				async (tx) => ((await tx.doc(Digest)) as DigestValue).pending[0] ?? null,
				context,
			);
			if (due === null || this.#proposing.has(due)) return;
			this.#proposing.add(due);
			let id: SubmissionId | undefined;
			try {
				id = await this.#admission(async () => {
					await this.#wakeHost({ ...this.#harness.wake(), active: true });
					const admitted = await this.#admitProposal(due);
					if (admitted === undefined) this.#restore = true;
					return admitted;
				});
			} finally {
				if (id === undefined) this.#proposing.delete(due);
			}
			// None for this one (the budget): on to the next.
			if (id === undefined) continue;
			void this.#afterProposal(due, id).catch(() => {});
			return;
		}
	}

	/** Once the proposal run of the Digest of `due` ends: note it, check the budget, and start the next Digest's. */
	async #afterProposal(due: number, id: SubmissionId): Promise<void> {
		try {
			await (await this.#harness.submission(id, context))?.wait(context);
			// The Harness is idle now and can't see what is still to do here: the host stays armed for it.
			await this.#admission(async () => {
				this.#restore = true;
				await this.#wakeHost({ ...this.#harness.wake(), active: true });
				await this.#root.commit((tx) => this.#proposalEnded(tx, due), context);
				await this.#checkBudget();
				await this.#proposeForDigests();
			});
		} finally {
			this.#proposing.delete(due);
		}
	}

	/** The run for the proposal of the Digest of `due`, admitted once; undefined when the budget was reached since. */
	async #admitProposal(due: number): Promise<SubmissionId | undefined> {
		for (;;) {
			const outcome = await this.#root.commit(async (tx): Promise<{ again: true } | { id?: SubmissionId }> => {
				const requestId = digestRunRequestId(due);
				const known = await tx.submissionByRequest(this.#root.id, requestId);
				if (known !== undefined) return { id: known.id };
				const post = await tx.submissionByRequest(this.#root.id, digestRequestId(due));
				const entry = post?.entry === undefined ? undefined : await tx.entry(post.entry);
				const digest = entry === undefined ? undefined : digestEntryOf(entry);
				const state = await this.#spendIn(tx);
				if (digest?.run === undefined || reached(state.spent, state.limit)) {
					if (digest?.run !== undefined && (await this.#notice(tx, state))) return { again: true };
					await this.#proposalEnded(tx, due);
					// The Digest then says why it has none, as one posted past the budget does.
					if (digest?.run !== undefined) ((await tx.doc(Digest)) as DigestValue).heldBack.push(due);
					return {};
				}
				const { proposals } = (await tx.doc(Digest)) as DigestValue;
				const id = await this.#root.admit(tx, {
					type: "input",
					content: digestPrompt({ due, digest: digest.text, stats: digest.run.stats }, proposals),
					requestId,
					entry: { kind: DIGEST_RUN_ENTRY, data: { due } },
				});
				return { id };
			}, context);
			if (!("again" in outcome)) return outcome.id;
		}
	}

	/** Note in `tx` that the proposal run of the Digest of `due` is over: without a proposal by now, it has none. */
	async #proposalEnded(tx: Tx, due: number): Promise<void> {
		const doc = (await tx.doc(Digest)) as DigestValue;
		doc.pending = doc.pending.filter((other) => other !== due);
	}

	/** The UTC day the budget's stored ledger is on (`YYYY-MM-DD`), read as is: reading it never starts a new day. */
	async budgetDay(): Promise<string | null> {
		return this.#root.commit(async (tx) => ((await tx.doc(Budget)) as BudgetValue).day, context);
	}

	/**
	 * Answer an owner command (`/audit`, `/budget`, `/character`, `/digest`, `/factory`, `/memory`, `/needs`, `/answer`,
	 * `/dismiss`, or a plain reply to a Needs you, see `#plainReply`) without the model: the line and Otto's reply go in the
	 * Conversation as one entry (an owner line and Otto's), in the commit that reads or changes what it is about. A `requestId` seen before finds the line and reply stored then instead, or undefined when the model got that line, and
	 * nothing is done here. Only an answer or a dismissal starts anything: the waiter of each Needs you it closes is woken
	 * after the reply is stored, with the host's wake-up armed first, to resume the work or, dismissed, only to end.
	 * With `unlessDismissed`, an answer the write finds its Needs you dismissed for stores nothing: only its outcome is
	 * returned.
	 */
	async #ownerCommand(
		command: OwnerCommand,
		text: string,
		requestId: string | undefined,
		{ unlessDismissed = false } = {},
	): Promise<OwnerCommandData | undefined> {
		const needs = command.kind === "needs" ? command.command : undefined;
		// Read committed Memory, or the audit log, before opening the Conversation write transaction.
		const read =
			command.kind === "memory"
				? await memoryReply(this.#harness, command.command, this.#memoryTopicSize, context)
				: command.kind === "audit"
					? await auditReply(this.#harness, command.command, this.#root.id, context)
					: undefined;
		const write = () =>
			this.#root.commit(async (tx) => {
				if (requestId !== undefined) {
					const known = await tx.submissionByRequest(this.#root.id, requestId);
					if (known?.type === "input") return undefined;
					const entry = known?.entry === undefined ? undefined : await tx.entry(known.entry);
					const data = entry === undefined ? undefined : ownerCommandOf(entry);
					if (data !== undefined) return data;
				}
				const data: OwnerCommandData =
					command.kind === "budget"
						? await this.#budgetReply(tx, text, command.command)
						: command.kind === "needs"
							? { text, ...(await this.#needsYouReply(tx, command.command)) }
							: {
									text,
									reply:
										command.kind === "digest"
											? await applyDigest(tx, command.command, this.#now())
											: command.kind === "character"
												? await applyCharacter(tx, command.command)
												: command.kind === "factory"
													? await this.#factoryReply(tx, command.command)
													: (read ?? ""),
								};
				if (unlessDismissed && data.outcome?.result === "dismissed") return data;
				await this.#root.admit(tx, {
					type: "write",
					entry: { kind: OWNER_COMMAND_ENTRY, data: { ...data, at: this.#harnessNow() } satisfies OwnerCommandData },
					...(requestId === undefined ? {} : { requestId }),
				});
				return data;
			}, context);
		if (needs?.kind !== "answer" && needs?.kind !== "dismiss") return write();
		// An answer that takes nothing (unknown, already answered, dismissed, invalid, or this say's own, stored before), or a
		// dismissal that closes nothing, starts no work: the host's wake-up is left as it is. One that will close a Needs you
		// arms the host before the commit that records it, so a process that stops between that commit and the delivery
		// comes back (`resume`, `open`) and delivers it.
		const closes = await this.#root.commit(async (tx) => {
			const doc = (await tx.doc(NeedsYou)) as NeedsYouValue;
			if (needs.kind === "answer") return "record" in checkAnswer(doc, needs.id, needs.answer);
			return openNeedsYou(doc).some(({ id }) => needs.ids.includes(id));
		}, context);
		// Only a request whose own answer was recorded delivers: any other leaves the answers still pending to theirs, or to
		// `resume`. An `/answer` stored before outcomes were kept has none, and may be one that was recorded; a plain reply
		// without one was asked which it means.
		const closedBy = ({ outcome, dismissals = [], needsYou }: OwnerCommandData): string[] => {
			if (needs.kind === "dismiss")
				return dismissals.filter(({ result }) => result === "dismissed").map((dismissal) => dismissal.needsYou);
			const recorded = outcome === undefined ? !("line" in needs) : outcome.result === "answered";
			return recorded ? [needsYou ?? needs.id] : [];
		};
		/** Wake the waiters of the Needs you items `data` closed, and no other. Whether it did. */
		const deliver = async (data: OwnerCommandData | undefined) =>
			data !== undefined && (await this.#wakeWaiters(closedBy(data)));
		if (!closes) {
			const data = await write();
			// The same say before a restart may have taken an answer it never delivered.
			await deliver(data);
			return data;
		}
		return this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			const data = await write();
			// The answer taken above resumes the work now, and a dismissed item's waiter ends. Closed
			// meanwhile by another caller, or by another copy of this request: nothing started here, so the host's wake-up goes
			// back to what is due once no other call is in flight (see `answer`). While another waiter is still to be woken, the
			// host stays armed instead: its wake-up sees to that one (`resume`).
			if (!(await deliver(data)) && (await this.#pendingWaiters()).length === 0) this.#restore = true;
			return data;
		});
	}

	/**
	 * Take a line that plainly answers an open Needs you as that `/answer`, or ask which one it means, both as an owner
	 * command. Undefined for any other line, which the model gets. A `requestId` seen before gets what it came to then,
	 * whatever is open now: the reply stored for it, or undefined when the model got the line.
	 */
	async #plainReply(text: string, requestId: string | undefined): Promise<OwnerCommandData | undefined> {
		const { known, stored, reply } = await this.#root.commit(async (tx) => {
			const known = requestId === undefined ? undefined : await tx.submissionByRequest(this.#root.id, requestId);
			const entry = known?.entry === undefined ? undefined : await tx.entry(known.entry);
			return {
				known: known !== undefined,
				stored: entry === undefined ? undefined : ownerCommandOf(entry),
				reply: plainReply(text, openNeedsYou((await tx.doc(NeedsYou)) as NeedsYouValue)),
			};
		}, context);
		if (known) {
			// Before a restart, it may have taken an answer it never delivered.
			if (stored?.needsYou !== undefined) await this.#wakeWaiters([stored.needsYou]);
			return stored;
		}
		if (reply === undefined) return undefined;
		const command =
			reply.kind === "which"
				? reply
				: { kind: "answer" as const, id: reply.id, answer: String(reply.option), line: text };
		return this.#ownerCommand({ kind: "needs", command }, text, requestId);
	}

	/** The reply to a `/factory` line in `tx`: the last Factory view, and whether it is live. It changes nothing. */
	async #factoryReply(tx: Tx, command: FactoryCommand): Promise<string> {
		if (command.kind === "malformed") return FACTORY_USAGE;
		const { open } = (await tx.doc(Awareness)) as AwarenessValue;
		// On the clock views are stamped with (`refreshView`).
		// A view kept from before Otto held a credential may show it.
		return this.#scrub(
			factoryText((await tx.doc(Snapshot)) as SnapshotValue, open, this.#reach.value, Date.now(), command.page),
		);
	}

	/** The reply to a `/budget` line in `tx`, which reads or sets the budget. */
	async #budgetReply(tx: Tx, text: string, command: BudgetCommand): Promise<OwnerCommandData> {
		const state = await this.#spendIn(tx);
		const { day: today, spent, budget } = state;
		let reply: string;
		if (command.kind === "set") {
			budget.limit = command.tokens;
			reply = budgetSetText(today, spent, command.tokens);
		} else {
			const limit = budget.limit ?? this.#dailyBudget;
			reply = command.kind === "show" ? budgetText(today, spent, limit) : budgetUsage(limit);
		}
		// The first to see today's spend at or over the budget (a lowered limit, say) records it here, with the notice in
		// this entry: a limit changed later can't take it back.
		const limit = budget.limit ?? this.#dailyBudget;
		const notify = reached(spent, limit) && !budget.notified;
		if (notify) budget.notified = true;
		return { text, reply, ...(notify ? { notice: budgetNotice(today, spent, limit) } : {}) };
	}

	/**
	 * The reply to a `/needs`, `/answer` or `/dismiss` line, or a plain reply, in `tx`: the open items, or what the answer
	 * or each dismissal came to.
	 */
	async #needsYouReply(
		tx: Tx,
		command: Extract<OwnerCommand, { kind: "needs" }>["command"],
	): Promise<Pick<OwnerCommandData, "reply" | "outcome" | "dismissals" | "needsYou">> {
		switch (command.kind) {
			case "list":
				return { reply: needsYouListText(openNeedsYou((await tx.doc(NeedsYou)) as NeedsYouValue)) };
			case "which":
				return { reply: whichText(openNeedsYou((await tx.doc(NeedsYou)) as NeedsYouValue)) };
			case "answer": {
				if ("line" in command) {
					// Another Needs you may have opened since the line was read: then it no longer says which one it means.
					const open = openNeedsYou((await tx.doc(NeedsYou)) as NeedsYouValue);
					if (plainReply(command.line, open)?.kind === "which") return { reply: whichText(open) };
				}
				const result = await takeAnswer(tx, command.id, command.answer);
				return {
					reply: answerText(command.id, result),
					outcome: outcomeOf(result),
					...(result.result === "answered" ? { needsYou: result.item.id } : {}),
				};
			}
			case "dismiss": {
				const dismissals: Dismissal[] = [];
				for (const id of command.ids) dismissals.push(await dismissNeedsYou(tx, id));
				return { reply: dismissText(dismissals), dismissals };
			}
			case "malformed":
				return { reply: needsYouUsage(command.command) };
			default: {
				const _exhaustive: never = command;
				return _exhaustive;
			}
		}
	}

	/** The Needs you items whose recorded answer or dismissal is not delivered to its waiter yet. */
	#pendingWaiters(): Promise<string[]> {
		return this.#root.commit(async (tx) => pendingWaiters((await tx.doc(NeedsYou)) as NeedsYouValue), context);
	}

	/**
	 * Wake the waiters of the Needs you items owner commands closed and haven't told them yet (see `takeAnswer`,
	 * `dismissNeedsYou`), each in a commit of its own, with the host's wake-up armed first. An answered one's resumes the
	 * work, and the budget is checked once that run is answered, as after an owner's line; a dismissed one's only ends.
	 * Nothing pending leaves the host's wake-up as it is. Whether it woke any. With `only`, it sees to those Needs you
	 * items and leaves the others as they are.
	 */
	async #wakeWaiters(only?: readonly string[]): Promise<boolean> {
		if (only?.length === 0) return false;
		const pending = (await this.#pendingWaiters()).filter((id) => only === undefined || only.includes(id));
		if (pending.length === 0) return false;
		return this.#admission(async () => {
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// A new UTC day starts its spend before this work spends anything.
			await this.#startDay();
			let delivered = false;
			for (const id of pending) {
				const waiter = await this.#root.commit((tx) => wakeWaiter(tx, id), context);
				if (waiter === undefined) continue;
				delivered = true;
			}
			await this.#checkResumes();
			// Delivered meanwhile by another caller: nothing started here (see `answer`). The host stays armed for an answer
			// still pending.
			if (!delivered && (await this.#pendingWaiters()).length === 0) this.#restore = true;
			return delivered;
		});
	}

	/** The Needs you items whose resumed run this process is waiting on, to check the budget once it is answered. */
	readonly #checking = new Set<string>();

	/**
	 * Check the budget once each run a Needs you's answer resumed is answered, in the background: it is the owner's own
	 * work, and it may cross the budget. Kept in the document (see `uncheckedResumes`), so a run whose answer a stopped
	 * process delivered is checked too. The waiter admits that run as it ends, under the Needs you's request ID.
	 */
	async #checkResumes(): Promise<void> {
		const unchecked = await this.#root.commit(
			async (tx) => uncheckedResumes((await tx.doc(NeedsYou)) as NeedsYouValue),
			context,
		);
		for (const { id, taskId } of unchecked) {
			if (this.#checking.has(id)) continue;
			this.#checking.add(id);
			void (async () => {
				await this.#harness.waitForTask(taskId, context);
				const resumed = await this.#root.commit(
					(tx) => tx.submissionByRequest(this.#root.id, needsYouRequestId(id)),
					context,
				);
				if (resumed !== undefined) await (await this.#harness.submission(resumed.id, context))?.wait(context);
				await this.#checkBudget();
				await this.#root.commit((tx) => markChecked(tx, id), context);
			})()
				.catch(() => {})
				.finally(() => this.#checking.delete(id));
		}
	}

	/**
	 * Answer one Needs you as the owner's `/answer` line does, for a client that needs to know what it came to: the line
	 * and Otto's reply go in the Conversation, and a recorded answer resumes the work. The same `requestId` again for the
	 * same Needs you, also after a restart, resolves to the first outcome, writes nothing and resumes nothing more. An
	 * answer to a dismissed Needs you resolves to `dismissed` and writes nothing at all.
	 */
	async answerRequest(request: AnswerRequest): Promise<AnswerOutcome> {
		const id = this.#scrub(request.needsYou);
		const answer = this.#scrub(request.answer).trim();
		const answered = await this.#ownerCommand(
			{ kind: "needs", command: { kind: "answer", id, answer } },
			`/answer ${id} ${answer}`.trimEnd(),
			`answer:${JSON.stringify([id, request.requestId])}`,
			{ unlessDismissed: true },
		);
		if (answered?.outcome === undefined) throw new Error("an /answer was stored without its outcome");
		return answered.outcome;
	}

	/**
	 * Dismiss the named Needs you items as the owner's `/dismiss` line does, for a client that needs to know what each came
	 * to, each ID once: the line and Otto's reply go in the Conversation, and nothing resumes. The same `requestId` again
	 * for the same set of items, in any order and also after a restart, resolves to the first results and writes nothing.
	 */
	async dismissRequest(request: DismissRequest): Promise<Dismissal[]> {
		const ids = [...new Set(request.needsYou.map((id) => this.#scrub(id)))];
		const dismissed = await this.#ownerCommand(
			{ kind: "needs", command: { kind: "dismiss", ids } },
			`/dismiss ${ids.join(" ")}`,
			`dismiss:${JSON.stringify([ids.toSorted(), request.requestId])}`,
		);
		if (dismissed?.dismissals === undefined) throw new Error("a /dismiss was stored without its results");
		return dismissed.dismissals;
	}

	/**
	 * Answer the Needs you `id` with an option's number (1-based) or the owner's own words. The answer wakes its waiter,
	 * which admits a follow-up input carrying the decision, the options, Otto's reasoning and the answer, and Otto
	 * carries on with that choice in a new run. That run is the owner's own work: it runs whatever the daily budget says.
	 * Resolves once the answer is stored: `already_answered` for one answered before, `dismissed` for a dismissed one,
	 * `not_found` for an unknown ID, `invalid` for an empty answer or an option number out of range.
	 */
	async answer(id: string, said: string): Promise<AnswerResult> {
		const answer = this.#scrub(said);
		// An answer that delivers nothing (unknown, already answered, dismissed, invalid) starts no work: the host's
		// wake-up is left as it is, so an idle Otto stays idle.
		const checked = await this.#root.commit(
			async (tx) => checkAnswer((await tx.doc(NeedsYou)) as NeedsYouValue, id, answer),
			context,
		);
		if (!("record" in checked)) return checked;
		return this.#admission(async () => {
			// Armed before the signal: it wakes the waiter, which starts a run.
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			// A new UTC day starts its spend before this work spends anything.
			await this.#startDay();
			// The resume's spend is counted by the next check (the next line, judgment event or answer).
			const result = await this.#root.commit((tx) => answerNeedsYou(tx, id, answer), context);
			// Answered meanwhile by another caller: nothing started here, so the host's wake-up goes back to what is due
			// once no other call armed it for work it hasn't committed yet (the Harness's wake-up doesn't show that).
			if (result.result !== "answered") this.#restore = true;
			return result;
		});
	}

	/**
	 * What a bridge welcomed now must get: the cancels of requests withdrawn lately (again after each welcome), then the run messages of the requests
	 * parked calls still wait on (their deadline not passed), oldest first, each marked sent first. It gets them again,
	 * with the same request IDs, and runs each once. `which` leaves the commands for later, or takes only them: they wait
	 * until the bridge has said where it runs.
	 */
	async pendingRuns(which: Resends = "all"): Promise<Array<RunMessage | CancelMessage>> {
		return this.#root.commit((tx) => takeResends(tx, this.#harnessNow(), which), context);
	}

	/**
	 * Refuse a resend from `pendingRuns` that would break a hard limit now in `cwd` (a ticket's run went live while it waited): its
	 * call wakes and says so. Whether it was refused; the bridge then gets its `cancel` instead. Undefined when it breaks
	 * one and its call can't be told any more (its deadline passed meanwhile, say): it isn't handed over either.
	 */
	async refuseRun({ requestId, action, params }: RunMessage, cwd: string | undefined): Promise<boolean | undefined> {
		const command = action === "command" ? (params as { command?: unknown }).command : undefined;
		if (typeof command !== "string") return false;
		const limit = await this.#gate.limit({ command }, cwd);
		if (limit === undefined) return false;
		const sent = await this.#root.commit((tx) => sentBefore(tx, requestId), context);
		const failure = sent
			? ({ kind: "interrupted", detail: limit } as const)
			: ({ kind: "refused", reason: limit } as const);
		return (await this.deliverRun(requestId, { ok: false, failure })) === "delivered" ? true : undefined;
	}

	/**
	 * Retract the claims of resends from `pendingRuns` that weren't handed over because their deadline had passed at the
	 * handoff: a call that was never handed to a bridge then says it did not run.
	 */
	async skippedRuns(requestIds: readonly string[]): Promise<void> {
		if (requestIds.length === 0) return;
		await this.#root.commit((tx) => retractResends(tx, requestIds), context);
	}

	/** The requests parked calls wait on, oldest first: each one's ID, action, deadline and whether it may have been sent. */
	async parkedRuns(): Promise<Array<{ requestId: string; action: string; deadline: number; sent: boolean }>> {
		return this.#root.commit(
			async (tx) =>
				((await tx.doc(Parked)) as ParkedValue).requests.map(({ requestId, action, deadline, sent }) => ({
					requestId,
					action,
					deadline,
					sent,
				})),
			context,
		);
	}

	/** The Harness clock, epoch milliseconds: parked calls' deadlines are on it. */
	harnessNow(): number {
		return this.#harnessNow();
	}

	/**
	 * Deliver the bridge's result for `requestId` to the parked call waiting on it, which wakes and answers with it. The
	 * signal's outcome, for the bridge's acknowledgment; `unknown_request` when no call waits on it (it was taken
	 * already, its deadline passed, also before the call woke to say so, or it was stopped), and then the host's wake-up is left as it is. The request is
	 * forgotten unless the result was `invalid`.
	 */
	async deliverRun(requestId: string, result: RunResult): Promise<AckOutcome> {
		if (!(await this.#root.commit((tx) => isPending(tx, requestId, this.#harnessNow()), context)))
			return "unknown_request";
		return this.#admission(async () => {
			// Armed before the signal: it wakes the parked call, which carries the run on.
			await this.#wakeHost({ ...this.#harness.wake(), active: true });
			const outcome = await this.#root.commit(
				(tx) => deliverResult(tx, requestId, result, this.#harnessNow()),
				context,
			);
			// Nothing woke here: the host's wake-up goes back to what is due once no other call is in flight.
			if (outcome !== "delivered") this.#restore = true;
			return outcome;
		});
	}

	/** The open Needs you items, oldest first, with their decision, options and Otto's reasoning. */
	async needsYou(): Promise<NeedsYouItem[]> {
		return this.#root.commit(async (tx) => openNeedsYou((await tx.doc(NeedsYou)) as NeedsYouValue), context);
	}

	/** Where each Needs you in `ids` stands, in that order: open, answered, dismissed or not found. */
	async needsYouStatus(ids: readonly string[]): Promise<NeedsYouStatus[]> {
		return this.#root.commit(async (tx) => statusesOf((await tx.doc(NeedsYou)) as NeedsYouValue, ids), context);
	}

	/** The audit log's newest `limit` records, newest first; those older than the record `before`, when given. */
	async auditRecords(query: { limit: number; before?: string }): Promise<AuditRecord[]> {
		const records = await auditRecords(this.#harness, query, context);
		return Promise.all(records.map((record) => settled(this.#harness, record, this.#root.id, context)));
	}

	/** The audit record `id`; undefined when there is none. */
	async auditRecord(id: string): Promise<AuditRecord | undefined> {
		const record = await auditRecord(this.#harness, id, context);
		return record && settled(this.#harness, record, this.#root.id, context);
	}

	/**
	 * Stop what Otto is doing for the owner: the running answer ends and the lines queued behind it are withdrawn. A
	 * parked call it was waiting on tells the bridge it no longer waits (`cancel`). Needs you waiters keep waiting.
	 */
	async stop(): Promise<void> {
		await this.#root.abort(context);
	}

	/** Reset model context without discarding the owner's Conversation or Memory. For tests and debugging. */
	async resetContext(): Promise<void> {
		await this.#root.reset(undefined, context);
	}

	async close(): Promise<void> {
		this.#laptop.close();
		await this.#harness.close(context);
	}
}

/** Write the tracked items back, when they changed. */
function keepTracked(doc: AwarenessValue, tracked: Readonly<AwarenessValue>): void {
	if (tracked === doc) return;
	doc.open = tracked.open;
	doc.settled = tracked.settled;
	if (tracked.evicted === undefined) delete doc.evicted;
	else doc.evicted = tracked.evicted;
}
