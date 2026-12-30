// What Otto tells its owner about the factory unasked, decided without the model: the durable record of the decisions
// and blockers it has seen open (tracked items), how a fresh Factory view or a judgment event changes it, and the words
// of the updates. The functions that decide are pure; `otto.ts` applies them in the commit that writes the update.
import { defineDoc, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { bandOf } from "./character.ts";
import { headlineFor, openQuestion } from "./judgment.ts";
import type { FactoryView, JudgmentEvent, JudgmentKind, ViewTicket } from "./protocol.ts";

/** How many open items are tracked, and how many settled identities are remembered: the oldest go first. */
export const MAX_OPEN_ITEMS = 100;
export const MAX_SETTLED = 500;

type Links = { readonly issue?: string; readonly pullRequest?: string };

/** What a ticket waits on the owner for, from a judgment event or a Factory view. */
export type Waiting = Links & {
	/** The judgment's fingerprint: the same from either source. */
	readonly identity: string;
	/** The ticket's key. */
	readonly ticket: string;
	/** The ticket as the owner knows it: its ref, else its key. */
	readonly name: string;
	readonly kind: JudgmentKind;
	/** Whether an open attention item asks for it, not the ticket's status alone. */
	readonly asked: boolean;
	readonly headline: string;
};

/** A tracked item: something a ticket waits on the owner for, as far as Otto knows. */
export type TrackedItem = Waiting & {
	/** By when it was read open as something new or confirmed open by a judgment: only a view read later can clear it. */
	readonly openAt: number;
	/** Whether Otto told the owner. Decided once, when it opens, by initiative as of then. */
	readonly reported: boolean;
};

/** `ticket` and `kind` when a view ruled out all the ticket waited for of that kind, whatever its identity. */
type Settled = {
	readonly identity: string;
	readonly at: number;
	readonly ticket?: string;
	readonly kind?: JudgmentKind;
};

export type AwarenessValue = {
	/** At most one per ticket and kind, oldest first. */
	open: TrackedItem[];
	/** The identities that are over, and as of when (the bridge's clock, as judgment events are ordered by it): a late judgment event or view doesn't open them again. Oldest first. */
	settled: Settled[];
};

export const Awareness = defineDoc<AwarenessValue & JsonObject>({
	kind: "otto.awareness",
	version: 1,
	scope: "session",
	initial: () => ({ open: [], settled: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

// --- Initiative ---

/** From the second band up Otto also tells of handoffs, and adds next steps. */
const tellsMore = (initiative: number) => bandOf(initiative) >= 1;
/** From the middle band up Otto also says when something it reported is over. */
const tellsCleared = (initiative: number) => bandOf(initiative) >= 2;
/** Whether Otto tells the owner of it. A manual approval is a decision that waits, so it counts in every band. */
const tells = (initiative: number, { kind, asked }: Waiting) => kind !== "handoff" || asked || tellsMore(initiative);

// --- Deciding ---

/** A change Otto tells the owner of. `now`: what became of the ticket whose item is over. */
export type Change =
	| { readonly change: "opened"; readonly item: Waiting }
	| { readonly change: "cleared"; readonly item: Waiting; readonly now: "going" | "waiting" | "closed" };

/**
 * The bridge names one thing a ticket waits for: the first of these it finds (`judge` in the bridge's `follower.ts`). So
 * a ticket that waits for an earlier one may still wait for a later one, unseen.
 */
export const JUDGED_FIRST = ["question", "limit", "handoff", "failure"] as const satisfies readonly JudgmentKind[];
const mayHide = (shown: JudgmentKind, kind: JudgmentKind) => JUDGED_FIRST.indexOf(shown) < JUDGED_FIRST.indexOf(kind);

/**
 * Whether a view shows that a ticket waits for nothing of `kind`: not when its details were left unread, nor when what it
 * waits for may hide it.
 */
const rulesOut = (waiting: ViewTicket["waiting"], kind: JudgmentKind) =>
	waiting === null || (waiting !== "unknown" && waiting.kind !== kind && !mayHide(waiting.kind, kind));

const waitingAt = (view: FactoryView, key: string) =>
	view.tickets.find((ticket) => ticket.key === key)?.waiting ?? null;

function bounded(open: readonly TrackedItem[], settled: AwarenessValue["settled"], at: number): AwarenessValue {
	// An item let go is settled, not forgotten: seen again, it would be told again.
	const dropped = open.slice(0, Math.max(0, open.length - MAX_OPEN_ITEMS)).map(({ identity }) => ({ identity, at }));
	return { open: open.slice(dropped.length), settled: [...settled, ...dropped].slice(-MAX_SETTLED) };
}

/**
 * Track what a ticket waits for, as read at `readAt` and open by `openAt`, and whether to tell the owner. Every time here
 * is the bridge's, compared only with its others: Otto's clock tells nothing of the order they were read in. Nothing to tell
 * when it is known already or over, or when a later read showed something else of that kind, or nothing, for the ticket. Another identity for the same ticket and kind is the same item going on (a failed ticket updated, say), unless
 * an attention item asks for either: another question, or a ticket ready for handoff once its approval was given, is
 * new, and takes the old one's place.
 */
function track(
	tracked: Readonly<AwarenessValue>,
	waiting: Waiting,
	{ readAt, openAt }: { readAt: number; openAt: number },
	initiative: number,
	fromJudgment: boolean,
): { tracked: Readonly<AwarenessValue>; tell: boolean } {
	const quiet = { tracked, tell: false };
	const confirmed = tracked.open.find(({ identity }) => identity === waiting.identity);
	if (confirmed !== undefined) {
		if (!fromJudgment || openAt <= confirmed.openAt) return quiet;
		// Keep the newer evidence even when the owner has already heard about this blocker.
		return {
			tracked: { ...tracked, open: tracked.open.map((item) => (item === confirmed ? { ...item, openAt } : item)) },
			tell: false,
		};
	}
	const settled = tracked.settled.find(({ identity }) => identity === waiting.identity);
	const alike = (other: { ticket?: string; kind?: JudgmentKind }) =>
		other.ticket === waiting.ticket && other.kind === waiting.kind;
	const same = tracked.open.find(alike);
	if (same !== undefined && openAt < same.openAt) return quiet;
	if (tracked.settled.some((past) => alike(past) && readAt <= past.at)) return quiet;
	if (same === undefined && settled !== undefined && !(fromJudgment && readAt > settled.at)) return quiet;
	const goesOn = same !== undefined && (settled !== undefined || !(same.asked || waiting.asked));
	const tell = !goesOn && tells(initiative, waiting);
	const item: TrackedItem = goesOn
		? { ...waiting, openAt, reported: same.reported }
		: { ...waiting, openAt, reported: tell };
	return {
		tracked: bounded(
			[...tracked.open.filter((other) => other !== same), item],
			[
				...tracked.settled.filter(({ identity }) => identity !== waiting.identity),
				...(same === undefined ? [] : [{ identity: same.identity, at: readAt }]),
			],
			readAt,
		),
		tell,
	};
}

/**
 * What a judgment event changes. `view` is the last Factory view.
 * One asked for before a view that shows its ticket waiting for nothing of its kind, or for something else of it, is out
 * of date, though its identity was never tracked: it changes nothing. If it is open after all, the next view tells it.
 */
export function seeJudgment(
	tracked: Readonly<AwarenessValue>,
	event: JudgmentEvent,
	initiative: number,
	view?: FactoryView,
): { tracked: Readonly<AwarenessValue>; tell: boolean } {
	const { readAt, answeredAt = readAt, ticket, kind, identity } = event;
	if (view !== undefined && readAt <= view.readAt) {
		const waiting = waitingAt(view, ticket);
		const another = waiting !== null && waiting !== "unknown" && waiting.kind === kind && waiting.identity !== identity;
		if (another || rulesOut(waiting, kind)) return { tracked, tell: false };
	}
	if (event.confirmation && !tracked.open.some((item) => item.identity === identity)) {
		return { tracked, tell: false };
	}
	return track(tracked, waitingIn(event), { readAt, openAt: answeredAt }, initiative, true);
}

/**
 * What a Factory view changes, and what of it to tell. A view is complete, so an item is over when its ticket isn't
 * listed or no longer waits for it; but not when the ticket's details were left unread (`unknown`), when what the ticket
 * waits for now may hide it, or when the item was read open after the view was.
 */
export function seeView(
	before: Readonly<AwarenessValue>,
	view: FactoryView,
	initiative: number,
): { tracked: Readonly<AwarenessValue>; changes: Change[] } {
	const { readAt } = view;
	const tickets = new Map(view.tickets.map((ticket) => [ticket.key, ticket]));
	const cleared: Change[] = [];
	const over = before.open.filter((item) => {
		const ticket = tickets.get(item.ticket);
		const waiting = ticket?.waiting ?? null;
		if (item.openAt > readAt || !rulesOut(waiting, item.kind)) return false;
		if (item.reported && tellsCleared(initiative)) {
			const became = ticket === undefined ? "closed" : waiting === null ? "going" : "waiting";
			cleared.push({ change: "cleared", item: { ...item, ...linksOf(ticket ?? {}) }, now: became });
		}
		return true;
	});
	let tracked = before;
	if (over.length > 0) {
		tracked = bounded(
			before.open.filter((item) => !over.includes(item)),
			[...before.settled, ...over.map(({ identity, ticket, kind }) => ({ identity, at: readAt, ticket, kind }))],
			readAt,
		);
	}
	const opened: Change[] = [];
	for (const ticket of view.tickets) {
		const item = waitingOn(ticket);
		if (item === undefined) continue;
		// A newer judgment of a lower-priority kind proves this kind was absent then. It can stop an
		// older opening, but is not itself a view and must not clear an item we already track.
		if (
			before.open.some(
				(other) => other.ticket === item.ticket && other.openAt > readAt && mayHide(item.kind, other.kind),
			)
		) {
			continue;
		}
		const seen = track(tracked, item, { readAt, openAt: readAt }, initiative, false);
		tracked = seen.tracked;
		if (seen.tell) opened.push({ change: "opened", item });
	}
	return { tracked, changes: [...opened, ...cleared] };
}

const linksOf = ({ issue, pullRequest }: Links): Links => ({
	...(issue === undefined ? {} : { issue }),
	...(pullRequest === undefined ? {} : { pullRequest }),
});

function waitingIn(event: JudgmentEvent): Waiting {
	const { ticket, kind, identity, data } = event;
	const question = openQuestion(kind, data);
	const name = data.ticket.displayRef ?? ticket;
	const headline = headlineFor(name, kind, data.ticket, question);
	return { identity, ticket, name, kind, asked: question !== undefined, headline, ...linksOf(event) };
}

function waitingOn(ticket: ViewTicket): Waiting | undefined {
	if (ticket.waiting === null || ticket.waiting === "unknown") return undefined;
	const { kind, identity, question } = ticket.waiting;
	const name = ticket.displayRef ?? ticket.key;
	const headline = headlineFor(name, kind, ticket, question ?? undefined);
	return { identity, ticket: ticket.key, name, kind, asked: question !== null, headline, ...linksOf(ticket) };
}

// --- Words ---

/** What the owner could do about it. A recommendation: never that Otto will do it. */
function nextStep({ kind, asked, pullRequest }: Waiting): string {
	switch (kind) {
		case "question":
			return "answer the agent's question in the factory.";
		case "limit":
			return "decide in the factory whether it may go past the limit.";
		case "handoff":
			if (asked) return "approve it in the factory, or say what should change.";
			return pullRequest === undefined ? "review the work and take it over." : "review the pull request and merge it.";
		case "failure":
			return "look at why it stopped, then retry it in the factory.";
		default: {
			const _exhaustive: never = kind;
			return _exhaustive;
		}
	}
}

const CLEARED: Readonly<Record<JudgmentKind, string>> = {
	question: "its question no longer waits on you",
	limit: "its limit no longer holds it up",
	handoff: "its handoff no longer waits on you",
	failure: "its failure no longer holds it up",
};

const AFTER_CLEARED = {
	going: "nothing to answer; check its progress when it suits you.",
	waiting: "see what it waits on you for now.",
	closed: "nothing to answer; check how it ended.",
} as const;

/** The issue or the pull request, as a link the phone can open; undefined when the factory gave neither. */
export function linkLine({
	kind,
	issue,
	pullRequest,
}: Links & { readonly kind: JudgmentKind | undefined }): string | undefined {
	const [url, what] =
		pullRequest !== undefined && (kind === "handoff" || issue === undefined)
			? [pullRequest, "pull request"]
			: [issue, "issue"];
	// A parenthesis in the URL would end the link early.
	return url === undefined ? undefined : `[Open the ${what}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`;
}

function footer(item: Waiting, step: string, initiative: number): string {
	const lines = [tellsMore(initiative) ? `Next step: ${step}` : undefined, linkLine(item)];
	return lines.filter((line) => line !== undefined).join("\n");
}

/** What ends Otto's post about a judgment event: the next step (none in the lowest band) and the link. May be empty. */
export function judgmentFooter(event: JudgmentEvent, initiative: number): string {
	const item = waitingIn(event);
	return footer(item, nextStep(item), initiative);
}

function changeText(change: Change, initiative: number): string {
	const { item } = change;
	const [headline, step] =
		change.change === "opened"
			? [item.headline, nextStep(item)]
			: [
					`[Ticket ${item.name} ${change.now === "closed" ? "is closed" : "moved on"}: ${CLEARED[item.kind]}.]`,
					AFTER_CLEARED[change.now],
				];
	return [headline, footer(item, step, initiative)].filter((part) => part !== "").join("\n");
}

/** One update for all of `changes`: Otto's whole line. */
export function updateText(changes: readonly Change[], initiative: number): string {
	const texts = changes.map((change) => changeText(change, initiative));
	if (texts.length === 1) return texts[0] ?? "";
	// The first headline isn't the whole line's here, so a client draws them all as text: no factory text in them may
	// make a link there.
	const plain = changes.map(({ item }, i) => {
		const text = texts[i] ?? "";
		return text.startsWith(item.headline)
			? item.headline.replaceAll("](", "] (") + text.slice(item.headline.length)
			: text;
	});
	return [`${changes.length} changes in the factory:`, ...plain].join("\n\n");
}

// --- The entry ---

/** The entry kind of an update: a write the model never sees and that starts no run, shown as Otto's line. */
export const AWARENESS_ENTRY = "otto.awareness-update";
export type AwarenessEntryData = { text: string };

/** The request ID of the update for a view read at `readAt`. Decided in one commit with the record, it can't repeat. */
export const awarenessRequestId = (readAt: number, [first]: readonly Change[]) =>
	`awareness:${readAt}:${first?.change}:${first?.item.identity}`;

/** Otto's line for an update; undefined for any other entry. */
export function awarenessOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== AWARENESS_ENTRY) return undefined;
	const text = (entry.data as { text?: unknown } | undefined)?.text;
	return typeof text === "string" ? text : undefined;
}
