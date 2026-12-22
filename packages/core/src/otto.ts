import { type Host, PluginError } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type Cursor,
	createRegistry,
	type EntryId,
	Harness,
	type Report,
	type Storage,
	type SubmissionId,
	type Tx,
	UsageDoc,
	type UsageState,
	type Wake,
} from "@earendil-works/pi-durable";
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
import type { OttoPrincipal } from "./conversation.ts";
import { ottoExtension } from "./extension.ts";
import { type FactoryReads, factoryExtension, NO_BRIDGE } from "./factory.ts";
import { type GitHubReads, githubExtension, NO_GITHUB } from "./github.ts";
import {
	HELD_JUDGMENT_ENTRY,
	isInputEntry,
	JUDGMENT_ENTRY,
	type JudgmentEntryData,
	judgmentHeadline,
	judgmentPrompt,
	judgmentRequestId,
} from "./judgment.ts";
import {
	DEFAULT_MEMORY_TOPIC_SIZE,
	type MemoryCommand,
	memoryCommand,
	memoryExtension,
	memoryReply,
	memorySectionTokens,
} from "./memory.ts";
import type { ModelRef } from "./model.ts";
import { type JudgmentEvent, newSayId, type SayId, type SayOutcome, type StatusData } from "./protocol.ts";
import { Reach, type ServeOptions, serveConversation } from "./serve.ts";
import { labelled, type ReadSource, readSources, Snapshot, type SnapshotValue, withTicket } from "./snapshot.ts";

const context = BACKGROUND_CONTEXT;

/** A line Otto answers itself, without the model: `/budget` or `/memory`. */
type OwnerCommand = { kind: "budget"; command: BudgetCommand } | { kind: "memory"; command: MemoryCommand };

/** The owner command a line is, or undefined for a line the model answers. */
function ownerCommand(text: string): OwnerCommand | undefined {
	const budget = budgetCommand(text);
	if (budget !== undefined) return { kind: "budget", command: budget };
	const memory = memoryCommand(text);
	return memory === undefined ? undefined : { kind: "memory", command: memory };
}

/** Today's spend against the budget, as of one commit. */
type Spend = { day: string; spent: number; limit: number; budget: BudgetValue };

export type OttoOptions = {
	readonly storage: Storage;
	readonly models: Models;
	readonly model: ModelRef;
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
	 * Where Otto's GitHub read tools read (`githubClient`, on the host's `fetch`). Without one, every read answers that no
	 * GitHub credential is set.
	 */
	readonly github?: GitHubReads;
	/** The daily budget in tokens until the owner sets one with `/budget <n>`; default 2,000,000. */
	readonly dailyBudgetTokens?: number;
	/** The clock the budget's UTC day is read from, epoch milliseconds; default `Date.now`. */
	readonly now?: () => number;
	/** How many entries a Memory Topic holds, N; default 12. Facts' times are read from `now`. */
	readonly memoryTopicSize?: number;
};

/** Otto over one Harness: the Conversation with its owner. */
export class Otto {
	readonly #harness: Harness;
	readonly #wakeHost: (wake: Wake) => Promise<void>;
	readonly #root: Conversation;
	readonly #dailyBudget: number;
	readonly #now: () => number;
	readonly #memoryTopicSize: number;
	/** The UTC day the budget's ledger is on, as this process last read or rebased it; null before the first check. */
	#budgetDay: string | null = null;
	readonly #reach = new Reach();

	private constructor(harness: Harness, root: Conversation, options: OttoOptions) {
		this.#harness = harness;
		this.#root = root;
		this.#wakeHost = options.wakeHost;
		this.#dailyBudget = options.dailyBudgetTokens ?? DEFAULT_DAILY_BUDGET_TOKENS;
		this.#now = options.now ?? Date.now;
		this.#memoryTopicSize = options.memoryTopicSize ?? DEFAULT_MEMORY_TOPIC_SIZE;
	}

	/**
	 * Open Otto on its storage, and continue what a lost process left: an unfinished run, due sleeps. The host's
	 * wake-up is armed before anything runs.
	 */
	static async open(options: OttoOptions): Promise<Otto> {
		const registry = createRegistry();
		registry.install(ottoExtension);
		registry.install(
			memoryExtension({
				...(options.memoryTopicSize === undefined ? {} : { topicSize: options.memoryTopicSize }),
				...(options.now === undefined ? {} : { now: options.now }),
			}),
		);
		registry.install(factoryExtension(options.factory ?? NO_BRIDGE));
		registry.install(githubExtension(options.github ?? NO_GITHUB));
		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				// What waits behind a run that fails (a judgment event Otto already acknowledged, say) runs next, as after an
				// answer: nothing else would start it, as the bridge no longer sends it.
				settings: { afterFailedRun: "continue" },
				onWake: (wake) => void options.wakeHost(wake).catch(() => {}),
				...(options.onReport ? { onReport: options.onReport } : {}),
			},
			context,
		);
		await options.wakeHost(harness.wake());
		const root = await harness.root(context, { agent: { model: options.model } });
		// The model is chosen when the Conversation starts; a changed setting moves it to the new one.
		const { model } = await root.agent(context);
		if (model?.provider !== options.model.provider || model.modelId !== options.model.modelId) {
			await root.configure({ model: options.model }, context);
		}
		const otto = new Otto(harness, root, options);
		// Today's spend counts from here when Otto has no day yet, or from now when its day is past.
		await otto.#startDay();
		harness.resume();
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
		await this.#wakeHost({ ...this.#harness.wake(), active: true });
		this.#harness.resume();
	}

	/**
	 * Say a line to Otto and wait for how it ends. `sayId` makes it idempotent: the same ID again, also after a restart,
	 * finds the same line and its answer instead of saying it twice.
	 */
	async say({ sayId, text }: { sayId: SayId; text: string }): Promise<SayOutcome> {
		const command = ownerCommand(text);
		if (command !== undefined) {
			return { kind: "answer", text: await this.#ownerCommand(command, text, `say:${sayId}`) };
		}
		await this.#wakeHost({ ...this.#harness.wake(), active: true });
		// A new UTC day starts its spend before this work spends anything.
		await this.#startDay();
		const submission = await this.#root.submit({ type: "input", content: text, requestId: `say:${sayId}` }, context);
		const settled = await submission.wait(context);
		// The answer may have crossed the budget: the notice goes in before the answer is returned.
		await this.#checkBudget();
		if (settled.status === "unanswered") {
			const { detail } = settled;
			return {
				kind: "unanswered",
				reason: settled.reason,
				...(detail === undefined ? {} : { detail: typeof detail === "string" ? detail : JSON.stringify(detail) }),
			};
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
		return { kind: "answer", text: labelled(answer, await this.#readSources(first, last), at) };
	}

	/**
	 * Admit a judgment event to the Conversation, once: under a request ID built from its revision, so the same event sent
	 * again (a drop before the acknowledgment, a bridge restart) finds the same submission. It is placed as its own entry
	 * (no owner line), the model looks into it, and Otto's post about it starts with the ticket and what happened (see
	 * `serve.ts`). The judged ticket's details refresh the Snapshot when it is first admitted. Resolves once the event is
	 * stored, not once it is answered. Past the daily budget (`mayWorkUnprompted`) it is held: written as Otto's line with
	 * its headline and a note, under the same request ID, and nothing runs for it.
	 */
	async judge(event: JudgmentEvent): Promise<void> {
		// Armed ahead when it looks like the event will run; whether it does is decided at admission, below.
		let armed = await this.mayWorkUnprompted();
		if (armed) await this.#wakeHost({ ...this.#harness.wake(), active: true });
		const requestId = judgmentRequestId(event.revision);
		const data: JudgmentEntryData = {
			revision: event.revision,
			ticket: event.ticket,
			kind: event.kind,
			headline: judgmentHeadline(event),
		};
		for (;;) {
			const outcome = await this.#root.commit(
				async (tx): Promise<{ again: true } | { id?: SubmissionId; held: boolean }> => {
					// Admitted already: the Snapshot isn't set back to what this older copy of the ticket says.
					if ((await tx.submissionByRequest(this.#root.id, requestId)) !== undefined) return { held: true };
					// Hold or run, decided on the spend as of this commit: an answer that crossed the budget since the check
					// above is counted.
					const state = await this.#spendIn(tx);
					const held = reached(state.spent, state.limit);
					// The notice comes first, in a commit of its own (one admission per commit); then this one again.
					if (held && (await this.#notice(tx, state))) return { again: true };
					// Runnable, but the host's wake-up wasn't armed: nothing is admitted until it is, then this is decided again.
					if (!held && !armed) return { again: true };
					const id = await this.#root.admit(
						tx,
						held
							? { type: "write", requestId, entry: { kind: HELD_JUDGMENT_ENTRY, data } }
							: { type: "input", content: judgmentPrompt(event), requestId, entry: { kind: JUDGMENT_ENTRY, data } },
					);
					const snapshot = (await tx.doc(Snapshot)) as SnapshotValue;
					// As old as the bridge's read of it, never newer than now (the bridge's clock may run ahead), and never over
					// details read later.
					const at = Math.min(event.readAt, Date.now());
					snapshot.tickets = withTicket(snapshot.tickets, { at, data: event.data });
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
	 * Write the factory's status, as the bridge read it after routine events, into the Snapshot, stamped with the Harness
	 * clock. Nothing goes to the Conversation and nothing runs: the host's wake-up isn't armed, so an idle Otto stays
	 * idle (and a Durable Object hibernates).
	 */
	async refreshStatus(data: StatusData): Promise<void> {
		await this.#root.commit(async (tx) => {
			const snapshot = (await tx.doc(Snapshot)) as SnapshotValue;
			snapshot.status = { at: Date.now(), data };
		}, context);
	}

	/**
	 * Say whether the factory can be reached now: a welcomed bridge is linked and it last said it reaches the factory. The
	 * host says so whenever that changes (a welcome, a report, a close, a replacement, a login's end) and when it starts;
	 * the `FactoryReach` contract's holders see it. In memory only: nothing is stored, nothing runs.
	 */
	setFactoryReachable(reachable: boolean): void {
		this.#reach.set(reachable);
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
	 * (`./factory-reach.ts`): whether the factory can be reached (`setFactoryReachable`) and when the Snapshot was taken.
	 */
	async serveConversation(options: Pick<ServeOptions, "onError">): Promise<Host<OttoPrincipal>> {
		// The Snapshot document exists from here on (its initial value, with no part yet), so it can be followed.
		await this.#root.commit(async (tx) => void (await tx.doc(Snapshot)), context);
		return serveConversation(
			{
				harness: this.#harness,
				say: (text, waitForAnswer, ctx) => this.#sayOverChord(text, waitForAnswer, ctx),
				// As a say through the bridge, under a fresh say ID: its outcome is this submission's own answer.
				ask: (text) => this.say({ sayId: newSayId(), text }),
				onError: options.onError,
				reach: this.#reach,
			},
			context,
		);
	}

	async #sayOverChord(text: string, waitForAnswer: boolean, ctx: Context): Promise<void> {
		// Answered at once, in the Conversation: there is no answer to wait for.
		const command = ownerCommand(text);
		if (command !== undefined) {
			await this.#ownerCommand(command, text, undefined);
			return;
		}
		await this.#wakeHost({ ...this.#harness.wake(), active: true });
		// A new UTC day starts its spend before this work spends anything.
		await this.#startDay();
		// No requestId: a Chord call is not resent, so each one is a new line (and never collides with `say:<sayId>`).
		const submission = await this.#root.submit({ type: "input", content: text }, ctx);
		this.#checkAfter(submission.id);
		if (!waitForAnswer) return;
		const settled = await submission.wait(ctx);
		if (settled.status === "unanswered") {
			throw new PluginError("unanswered", `Otto did not answer: ${settled.reason}`);
		}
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
		const data: BudgetNoticeData = { text: budgetNotice(day, spent, limit) };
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
	 * Whether Otto may start model work nobody asked for (a judgment event; later Digests and Second opinions): only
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

	/** The UTC day the budget's stored ledger is on (`YYYY-MM-DD`), read as is: reading it never starts a new day. */
	async budgetDay(): Promise<string | null> {
		return this.#root.commit(async (tx) => ((await tx.doc(Budget)) as BudgetValue).day, context);
	}

	/**
	 * Answer an owner command (`/budget`, `/memory`) without the model: the line and Otto's reply go in the Conversation
	 * as one entry (an owner line and Otto's), in the commit that reads or sets the budget. Nothing runs, so the host's
	 * wake-up isn't armed. A `requestId` seen before finds the reply given then instead.
	 */
	async #ownerCommand(command: OwnerCommand, text: string, requestId: string | undefined): Promise<string> {
		// Memory is read as committed, before the commit that places the line: it reads, and writes nothing.
		const memory =
			command.kind === "memory"
				? await memoryReply(this.#harness, command.command, this.#memoryTopicSize, context)
				: undefined;
		return this.#root.commit(async (tx) => {
			if (requestId !== undefined) {
				const known = await tx.submissionByRequest(this.#root.id, requestId);
				const entry = known?.entry === undefined ? undefined : await tx.entry(known.entry);
				const data = entry === undefined ? undefined : ownerCommandOf(entry);
				if (data !== undefined) return data.reply;
			}
			const data: OwnerCommandData =
				command.kind === "budget" ? await this.#budgetReply(tx, command.command, text) : { text, reply: memory ?? "" };
			await this.#root.admit(tx, {
				type: "write",
				entry: { kind: OWNER_COMMAND_ENTRY, data },
				...(requestId === undefined ? {} : { requestId }),
			});
			return data.reply;
		}, context);
	}

	/** A `/budget` line's entry, in the commit `tx` that reads or sets the budget. */
	async #budgetReply(tx: Tx, command: BudgetCommand, text: string): Promise<OwnerCommandData> {
		const { day: today, spent, budget } = await this.#spendIn(tx);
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
	 * Start a fresh context for the model: what was said before stays in the Conversation for the owner, but the model no
	 * longer sees it, so what it knows of earlier days comes from Memory. For tests and debugging.
	 */
	async resetContext(): Promise<void> {
		await this.#root.reset(undefined, context);
	}

	async close(): Promise<void> {
		await this.#harness.close(context);
	}
}
