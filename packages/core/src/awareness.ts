// What Otto tells its owner about the factory unasked, decided without the model: the durable record of the decisions
// and blockers it has seen open (tracked items), how a fresh Factory view or a judgment event changes it, and the words
// of the updates. The functions that decide are pure; `otto.ts` applies them in the commit that writes the update.
import { defineDoc, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { bandOf } from "./character.ts";
import {
	HELD_JUDGMENT_ENTRY,
	happenedOf,
	headlineFor,
	headlineParts,
	JUDGMENT_ENTRY,
	type JudgmentEntryData,
	judgmentRequestId,
	openQuestion,
} from "./judgment.ts";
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
	/**
	 * When `reported`, the headline Otto told the owner of it with, though the item has gone on since under another; null
	 * when no line of Otto's has it. Absent in an item kept before this was: see {@link ToldLines}.
	 */
	readonly toldAs?: string | null;
	/**
	 * Which of Otto's posts told the owner of it ({@link toldKeyOf}): another decision's may have the same headline, as when
	 * an agent asks the same again. Absent when none did, or none was found.
	 */
	readonly toldBy?: string;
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
	/** Items let go past the bound though their tickets may still wait: only for whether and how Otto told of them. */
	evicted?: TrackedItem[];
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

type OfTicket = { readonly ticket?: string; readonly kind?: JudgmentKind };
const alike = (one: OfTicket) => (other: OfTicket) => other.ticket === one.ticket && other.kind === one.kind;

/** `evicted` as a field, left out when there is none. */
const evictedField = (evicted: TrackedItem[]) => (evicted.length === 0 ? {} : { evicted });

function bounded(
	open: readonly TrackedItem[],
	settled: AwarenessValue["settled"],
	at: number,
	evicted: readonly TrackedItem[] = [],
): AwarenessValue {
	// An item let go is settled, not forgotten: seen again, it would be told again.
	const gone = open.slice(0, Math.max(0, open.length - MAX_OPEN_ITEMS));
	const dropped = gone.map(({ identity }) => ({ identity, at }));
	return {
		open: open.slice(gone.length),
		settled: [...settled, ...dropped].slice(-MAX_SETTLED),
		...evictedField([
			// One of each ticket and kind, but never one told for the same one kept quiet.
			...evicted.filter(
				(item) => !gone.some((one) => alike(item)(one) && (one.reported || one.identity !== item.identity)),
			),
			...gone,
		]),
	};
}

/**
 * Forget the evicted items that `view` shows are over. All that it may still show waiting stay, so the view bounds them;
 * of those read open after it, only the last ones.
 */
function pruned(tracked: Readonly<AwarenessValue>, view: FactoryView | undefined): Readonly<AwarenessValue> {
	const { evicted, ...rest } = tracked;
	if (evicted === undefined) return tracked;
	const waits = new Map(view?.tickets.map(({ key, waiting }) => [key, waiting]));
	const inView = ({ ticket, kind, identity }: TrackedItem) => {
		const waiting = waits.get(ticket) ?? null;
		if (waiting !== null && waiting !== "unknown" && waiting.kind === kind) return waiting.identity === identity;
		return !rulesOut(waiting, kind);
	};
	const newer = evicted.filter((item) => !inView(item) && (view === undefined || item.openAt > view.readAt));
	const kept = new Set(newer.slice(-MAX_SETTLED));
	const left = evicted.filter((item) => kept.has(item) || inView(item));
	return left.length === evicted.length ? tracked : { ...rest, ...evictedField(left) };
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
	{ readAt, openAt, toldBy }: { readAt: number; openAt: number; toldBy: string },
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
	const isAlike = alike(waiting);
	const same = tracked.open.find(isAlike);
	if (same !== undefined && openAt < same.openAt) return quiet;
	if (tracked.settled.some((past) => isAlike(past) && readAt <= past.at)) return quiet;
	if (same === undefined && settled !== undefined && !(fromJudgment && readAt > settled.at)) return quiet;
	const goesOn = same !== undefined && (settled !== undefined || !(same.asked || waiting.asked));
	const tell = !goesOn && tells(initiative, waiting);
	const item: TrackedItem = goesOn
		? {
				...waiting,
				openAt,
				reported: same.reported,
				...(same.toldAs === undefined ? {} : { toldAs: same.toldAs }),
				...(same.toldBy === undefined ? {} : { toldBy: same.toldBy }),
			}
		: { ...waiting, openAt, reported: tell, ...(tell ? { toldAs: waiting.headline, toldBy } : {}) };
	return {
		tracked: bounded(
			[...tracked.open.filter((other) => other !== same), item],
			[
				...tracked.settled.filter(({ identity }) => identity !== waiting.identity),
				...(same === undefined ? [] : [{ identity: same.identity, at: readAt }]),
			],
			readAt,
			// Told anew, what Otto told of it before is no longer the line to go to.
			tell ? tracked.evicted?.filter((item) => !isAlike(item)) : tracked.evicted,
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
	const toldBy = judgmentRequestId(event.revision);
	const seen = track(tracked, waitingIn(event), { readAt, openAt: answeredAt, toldBy }, initiative, true);
	return { ...seen, tracked: pruned(seen.tracked, view) };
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
			before.evicted,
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
		const seen = track(tracked, item, { readAt, openAt: readAt, toldBy: updateKey(readAt) }, initiative, false);
		tracked = seen.tracked;
		if (seen.tell) opened.push({ change: "opened", item });
	}
	return { tracked: pruned(tracked, view), changes: [...opened, ...cleared] };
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
/** `readAt`: of the view it tells of. `at`: when it was written (the Harness clock). Each absent in an entry kept before it was. */
export type AwarenessEntryData = { text: string; readAt?: number; at?: number };

const updateKey = (readAt: number) => `update:${readAt}`;

/** What tells one of Otto's posts about what waits on the owner from any other, for {@link TrackedItem.toldBy}; undefined for any other entry. */
export function toldKeyOf(entry: EntryRecord): string | undefined {
	if (entry.kind === JUDGMENT_ENTRY || entry.kind === HELD_JUDGMENT_ENTRY) {
		return judgmentRequestId((entry.data as JudgmentEntryData).revision);
	}
	if (entry.kind !== AWARENESS_ENTRY) return undefined;
	const { readAt } = entry.data as AwarenessEntryData;
	return readAt === undefined ? `entry:${entry.id}` : updateKey(readAt);
}

/** The request ID of the update for a view read at `readAt`. Decided in one commit with the record, it can't repeat. */
export const awarenessRequestId = (readAt: number, [first]: readonly Change[]) =>
	`awareness:${readAt}:${first?.change}:${first?.item.identity}`;

/** Otto's line for an update; undefined for any other entry. */
export function awarenessOf(entry: EntryRecord): string | undefined {
	if (entry.kind !== AWARENESS_ENTRY) return undefined;
	const text = (entry.data as { text?: unknown } | undefined)?.text;
	return typeof text === "string" ? text : undefined;
}

/** One item that a line of Otto's told the owner of. `ticket` is its key, when the entry says it. */
type Told = {
	readonly ticket?: string;
	readonly name: string;
	readonly kind: JudgmentKind;
	readonly headline: string;
	readonly lines: readonly string[];
	/** The post it is in ({@link toldKeyOf}). */
	readonly by: string;
};

/** What `entry` tells the owner is open. One change of an update is the whole line; each of several is a paragraph. */
function toldIn(entry: EntryRecord): Told[] {
	const by = toldKeyOf(entry);
	if (by === undefined) return [];
	if (entry.kind === JUDGMENT_ENTRY || entry.kind === HELD_JUDGMENT_ENTRY) {
		const { ticket, kind, headline } = entry.data as JudgmentEntryData;
		return [{ ticket, name: headlineParts(headline)?.name ?? ticket, kind, headline, lines: [], by }];
	}
	return (awarenessOf(entry) ?? "").split("\n\n").flatMap((part) => {
		// A headline is one line, and starts its paragraph.
		const [headline = "", ...lines] = part.split("\n");
		const parts = headlineParts(headline);
		return parts === undefined ? [] : [{ ...parts, headline, lines, by }];
	});
}

/** A ticket's key is `<slug>-<hash8>`, the slug made of the ref it started with, whatever its ref is now. */
const slugOfKey = (key: string) => key.replace(/-[0-9a-f]{8}$/, "");
const slugOfRef = (ref: string) => ref.replace(/[^a-z0-9]+/gi, "-").toLowerCase();

/** The link lines a ticket's updates may have. */
const linkLines = (links: Links) =>
	(["handoff", undefined] as const).flatMap((kind) => linkLine({ ...linksOf(links), kind }) ?? []);

/** As an update of several changes writes a headline. */
const inUpdate = (headline: string) => headline.replaceAll("](", "] (");

/** What tells a ticket in a line of Otto's: the names it is known by now, and its links. */
type Marks = { readonly names: Set<string>; readonly links: Set<string> };

/**
 * Finds the lines that told of `items`, from Otto's entries read newest first: the newest that told of an item is the one
 * to go to, as an item told anew takes the old one's place. An update names a ticket by its ref as of then, and links to
 * its issue or pull request as of then. Either may have changed, or be another ticket's by now, so a line is a ticket's
 * when both tell it, or its key does; what only one of them tells is a guess, for an item with no line of its own.
 */
export class ToldLines {
	readonly #missing: Set<TrackedItem>;
	readonly #tickets = new Map<string, Marks>();
	readonly #own = new Map<TrackedItem, Told>();
	/** The newest line that may have told of each item. */
	readonly #guessed = new Map<TrackedItem, Told>();

	constructor(items: readonly TrackedItem[], view: FactoryView | undefined) {
		this.#missing = new Set(items);
		const mark = (ticket: string, name: string, links: Links) => {
			const marks = this.#tickets.get(ticket) ?? { names: new Set([ticket]), links: new Set() };
			marks.names.add(name);
			for (const line of linkLines(links)) marks.links.add(line);
			this.#tickets.set(ticket, marks);
		};
		for (const item of items) mark(item.ticket, item.name, item);
		for (const ticket of view?.tickets ?? []) mark(ticket.key, ticket.displayRef ?? ticket.key, ticket);
	}

	/** Whether every item has a line of its own: older entries change nothing. */
	get done(): boolean {
		return this.#missing.size === 0;
	}

	read(entry: EntryRecord): void {
		if (this.done) return;
		for (const told of toldIn(entry)) {
			const items = [...this.#missing].filter((item) => fits(told, item));
			if (items.length === 0) continue;
			const { owner, guesses } = this.#ticketsOf(told);
			for (const item of items) {
				if (item.ticket === owner) {
					this.#own.set(item, told);
					this.#missing.delete(item);
				} else if (guesses.includes(item.ticket) && !this.#guessed.has(item)) {
					this.#guessed.set(item, told);
				}
			}
		}
	}

	/** The headline each item was told with and the post that told it, by its identity, once the entries are read; none for one it can't tell. */
	found(): Map<string, { toldAs: string; toldBy: string }> {
		const guessed = [...this.#guessed].filter(([item]) => this.#missing.has(item));
		// A line told of one ticket: two that have nothing else can't both have it.
		const alone = guessed.filter(([item, told]) => !guessed.some(([other, line]) => other !== item && line === told));
		return new Map(
			[...this.#own, ...alone].map(([item, { headline, by }]) => [
				item.identity,
				// As the item has it, not as an update of several writes it.
				{ toldAs: headline === inUpdate(item.headline) ? item.headline : headline, toldBy: by },
			]),
		);
	}

	/** The ticket a line is sure to be of, or else those it may be of: the one with its name, and the one with its link. */
	#ticketsOf(told: Told): { owner?: string; guesses: string[] } {
		if (told.ticket !== undefined) return { owner: told.ticket, guesses: [] };
		if (this.#tickets.has(told.name)) return { owner: told.name, guesses: [] };
		const slug = slugOfRef(told.name);
		const having = (has: (key: string, marks: Marks) => boolean) =>
			[...this.#tickets].filter(([key, marks]) => has(key, marks)).map(([key]) => key);
		const named = having((_key, { names }) => names.has(told.name));
		const made = having((key) => slugOfKey(key) === slug);
		const linked = having((_key, { links }) => told.lines.some((line) => links.has(line)));
		const both = linked.filter((key) => named.includes(key) || made.includes(key));
		// The surest that tell any; two tickets that are as sure tell nothing.
		const sure = both.length > 0 ? both : made;
		if (sure.length > 0) return { ...(sure.length === 1 ? { owner: sure[0] as string } : {}), guesses: [] };
		return { guesses: [named, linked].flatMap((tickets) => (tickets.length === 1 ? tickets : [])) };
	}
}

/** Whether a line may have told of `item`, by what it says happened. */
function fits(told: Told, item: TrackedItem): boolean {
	if (told.kind !== item.kind) return false;
	// An item let go may not have been told, or another of its kind was since: its own words tell. A failure or a limit
	// that nothing asks about is always told, and goes on under other words.
	if (item.reported || !(item.asked || item.kind === "handoff")) return true;
	const words = happenedOf(told);
	return words === happenedOf(item) || words === happenedOf({ name: item.name, headline: inUpdate(item.headline) });
}

/**
 * What `view` shows waiting that is settled and has no item: let go before Otto kept `evicted`, or over and seen again.
 * Whether Otto told of it is only in the Conversation. `reported` is false until it is found there.
 */
export function unrecorded(
	{ open, settled, evicted = [] }: Readonly<AwarenessValue>,
	view: FactoryView,
): TrackedItem[] {
	const known = new Set([...open, ...evicted].map(({ identity }) => identity));
	const past = new Set(settled.map(({ identity }) => identity));
	return view.tickets.flatMap((ticket) => {
		const item = waitingOn(ticket);
		if (item === undefined || known.has(item.identity) || !past.has(item.identity)) return [];
		return [{ ...item, openAt: view.readAt, reported: false }];
	});
}
