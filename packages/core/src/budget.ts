// Otto's daily budget: the tokens all model spend in its Harness may use per UTC day. Spend is pi-durable's usage
// records (`Usage.totalTokens`, cache reads and writes included), summed over the Session; today's spend is that total
// less the total at the day's start, kept in Otto's own document so it commits with the Harness and outlives a restart.
// The owner sees it with `/budget` and sets it with `/budget <n>`, answered by Otto without a model run.
import { defineDoc, type EntryRecord, type JsonObject, type UsageState } from "@earendil-works/pi-durable";
import { arr, compile } from "@earendil-works/pi-schema";
import { AnswerOutcome, Dismissal } from "./conversation.ts";

/** The daily budget when the owner set none and the host gives none: 2,000,000 tokens. */
export const DEFAULT_DAILY_BUDGET_TOKENS = 2_000_000;

export type BudgetValue = {
	/** The UTC day the baseline is for, `YYYY-MM-DD`; null until the first check. */
	day: string | null;
	/** The Session's total tokens at the start of `day`. */
	baseline: number;
	/** The owner's budget in tokens, set with `/budget <n>`; null for the host's default. */
	limit: number | null;
	/** Whether the owner was told today that Otto reached the budget. */
	notified: boolean;
};

/** The budget document. Small; every few changes it is stored whole. */
export const Budget = defineDoc<BudgetValue & JsonObject>({
	kind: "otto.budget",
	version: 1,
	scope: "session",
	initial: () => ({ day: null, baseline: 0, limit: null, notified: false }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** The UTC day of `at` (epoch milliseconds), `YYYY-MM-DD`. */
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

const DAY_MS = 24 * 60 * 60_000;

/** The next 00:00 UTC strictly after `at` (epoch milliseconds): when the next UTC day, and its budget, starts. */
export const nextUtcMidnight = (at: number) => (Math.floor(at / DAY_MS) + 1) * DAY_MS;

/** The 00:00 UTC that ends the UTC day `day` (`YYYY-MM-DD`). */
export const dayEndOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`) + DAY_MS;

/** The Session's total tokens: every model's and tool's `totalTokens`. */
export function totalTokens(usage: UsageState): number {
	let total = 0;
	for (const bucket of [usage.models, usage.tools]) {
		for (const entry of Object.values(bucket)) total += entry.totalTokens;
	}
	return total;
}

/**
 * Start a new day when the clock is past the budget's day: its spend counts from `total`, and the owner hasn't been
 * told yet. A clock set back never rebases. Returns whether it rebased.
 */
export function rebase(budget: BudgetValue, today: string, total: number): boolean {
	if (budget.day !== null && budget.day >= today) return false;
	budget.day = today;
	budget.baseline = total;
	budget.notified = false;
	return true;
}

/** Today's spend: the total since the day's start (never below zero). */
export const spentToday = (budget: BudgetValue, total: number) => Math.max(0, total - budget.baseline);

/** Whether today's spend reached the budget: unprompted work waits for the next UTC day. */
export const reached = (spent: number, limit: number) => spent >= limit;

/**
 * A host's daily budget setting (a Worker var, say): unset or empty for the default, else a positive integer of tokens.
 * Throws for anything else.
 */
export function parseDailyBudget(value: string | number | undefined): number {
	if (value === undefined || value === "") return DEFAULT_DAILY_BUDGET_TOKENS;
	const tokens = typeof value === "number" ? value : parseTokens(value.trim());
	if (tokens === undefined || !Number.isSafeInteger(tokens) || tokens <= 0) {
		throw new Error(`a daily budget is a positive whole number of tokens, not ${JSON.stringify(value)}`);
	}
	return tokens;
}

/** A positive integer of tokens, written in digits; undefined for anything else. */
function parseTokens(text: string): number | undefined {
	if (!/^\d+$/.test(text)) return undefined;
	const tokens = Number(text);
	return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

/** A `/budget` line: show the budget, set it, or one Otto can't read. Undefined for any other line. */
export type BudgetCommand = { kind: "show" } | { kind: "set"; tokens: number } | { kind: "malformed" };

export function budgetCommand(text: string): BudgetCommand | undefined {
	const match = /^\/budget(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match === null) return undefined;
	const argument = match[1]?.trim() ?? "";
	if (argument === "") return { kind: "show" };
	const tokens = parseTokens(argument);
	return tokens === undefined ? { kind: "malformed" } : { kind: "set", tokens };
}

const tokens = (count: number) => `${count.toLocaleString("en-US")} token${count === 1 ? "" : "s"}`;

/** Today's spend against the budget, in words, with the UTC day. */
export const budgetText = (day: string, spent: number, limit: number) =>
	`Today (${day}, UTC) Otto has spent ${tokens(spent)} of its daily budget of ${tokens(limit)}.`;

/** What `/budget` with an argument Otto can't read answers. */
export const budgetUsage = (limit: number) =>
	`Usage: /budget shows today's spend against the daily budget; /budget <n> sets the daily budget to n tokens, a ` +
	`positive whole number. The budget is unchanged: ${tokens(limit)}.`;

/** What `/budget <n>` answers. */
export const budgetSetText = (day: string, spent: number, limit: number) =>
	`Daily budget set to ${tokens(limit)}. ${budgetText(day, spent, limit)}`;

/** What Otto posts, once a UTC day, when its spend first reaches the budget. */
export const budgetNotice = (day: string, spent: number, limit: number) =>
	`Otto reached today's budget: ${tokens(spent)} spent of ${tokens(limit)} (${day}, UTC). Unprompted work, such as ` +
	"looking into judgment events, is paused until 00:00 UTC. Your messages are still answered.";

/** The entry the budget notice is written as: a line of Otto's, which no model sees and which starts no run. */
export const BUDGET_NOTICE_ENTRY = "otto.budget-notice";
/** `at`: when it was written (the Harness clock); absent in an entry kept before it was. */
export type BudgetNoticeData = { text: string; at?: number };

/** The text of a budget notice entry; undefined for any other entry. */
export function budgetNoticeOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== BUDGET_NOTICE_ENTRY) return undefined;
	const text = (entry.data as { text?: unknown } | undefined)?.text;
	return typeof text === "string" ? text : undefined;
}

/**
 * The entry a line Otto answers itself (a `/budget` line) is placed as: the owner's line and Otto's reply, both shown in
 * the Conversation, neither seen by the model, and no run started. Kept in one entry so the line never shows without
 * its reply, and the same say again finds both.
 */
export const OWNER_COMMAND_ENTRY = "otto.command";
export type OwnerCommandData = {
	text: string;
	reply: string;
	/** The budget notice, when this line was the first today to see the spend at or over the budget. */
	notice?: string;
	/** What an `/answer` came to, so the same request again gets it without answering twice. */
	outcome?: AnswerOutcome;
	/** What a `/dismiss` came to for each Needs you it named, so the same request again gets it and dismisses nothing more. */
	dismissals?: Dismissal[];
	/** The Needs you whose answer this line recorded: the same request again sees to the delivery of that one alone. */
	needsYou?: string;
	/** When it was written (the Harness clock), for the line, the reply and the notice; absent in an entry kept before it was. */
	at?: number;
};

const recordedOutcome = compile(AnswerOutcome);
const recordedDismissals = compile(arr(Dismissal));

/** The line and reply of an owner command entry; undefined for any other entry. */
export function ownerCommandOf(entry: EntryRecord): OwnerCommandData | undefined {
	if (entry.kind !== OWNER_COMMAND_ENTRY) return undefined;
	const { text, reply, notice, outcome, dismissals, needsYou } = (entry.data ?? {}) as {
		[key in keyof OwnerCommandData]?: unknown;
	};
	if (typeof text !== "string" || typeof reply !== "string") return undefined;
	return {
		text,
		reply,
		...(typeof notice === "string" ? { notice } : {}),
		...(recordedOutcome.check(outcome) ? { outcome } : {}),
		...(recordedDismissals.check(dismissals) ? { dismissals } : {}),
		...(typeof needsYou === "string" ? { needsYou } : {}),
	};
}
