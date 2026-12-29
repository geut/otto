// Otto's side of the Chord Conversation: the contract's object over the Harness's root Conversation view.
import { createHost, defineFacet, forbidden, type Host, type HostError } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { WatchCall } from "@earendil-works/chord/watch";
import {
	type ConversationView,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	type Observer,
	ROOT_CONVERSATION_ID,
	type Conversation as Transcript,
} from "@earendil-works/pi-durable";
import { budgetNoticeOf, ownerCommandOf } from "./budget.ts";
import { CharacterDoc, type CharacterValue } from "./character.ts";
import { Character } from "./character-contract.ts";
import {
	type AnswerOutcome,
	type AnswerRequest,
	answerOutcomeV4,
	COMMAND_REPLY_ID_SUFFIX,
	Conversation,
	type Dismissal,
	type DismissRequest,
	type ImageOutcome,
	type ImageRead,
	type ImageRequest,
	type LineImage,
	type NeedsYouOpen,
	type NeedsYouStatus,
	needsYouText,
	OttoHost,
	type OttoPrincipal,
	type RunningTool,
	withImageMarker,
} from "./conversation.ts";
import { Digest, type DigestValue, digestOf } from "./digest.ts";
import { FactoryReach } from "./factory-reach.ts";
import { imageEntryOf } from "./image.ts";
import { DIGEST_RUN_ENTRY, heldJudgmentOf, isInputEntry, judgmentHeadlineOf, posted } from "./judgment.ts";
import { NeedsYou, type NeedsYouValue, needsYouOf, openAsked, openGatedCalls, openNeedsYou } from "./needs-you.ts";
import type { SayOutcome } from "./protocol.ts";
import { membershipDigest, PushDoc, type PushValue } from "./push.ts";
import { Push } from "./push-contract.ts";
import { labelled, type ReadSource, readSources, Snapshot, type SnapshotValue } from "./snapshot.ts";

/** How many of the newest entries the served Conversation holds at least (the view's window). */
const WINDOW = 50;

export type ServeOptions = {
	readonly harness: Harness;
	/** Say a line to the root Conversation, optionally waiting for its own answer. */
	readonly say: (text: string, waitForAnswer: boolean, context: Context) => Promise<void>;
	/** Say a line to the root Conversation and resolve to how this submission ended (`Otto.ask`). */
	readonly ask: (text: string) => Promise<SayOutcome>;
	/** Answer one Needs you, once per request ID (`Otto.answerRequest`). */
	readonly answerNeedsYou: (request: AnswerRequest) => Promise<AnswerOutcome>;
	/** Dismiss the named Needs you items, once per request ID (`Otto.dismissRequest`). */
	readonly dismissNeedsYou: (request: DismissRequest) => Promise<Dismissal[]>;
	/** Where each named Needs you stands (`Otto.needsYouStatus`). */
	readonly needsYouStatus: (ids: readonly string[]) => Promise<NeedsYouStatus[]>;
	/** Say one image, once per request ID (`Otto.sayImage`). */
	readonly sayImage: (request: ImageRequest) => Promise<ImageOutcome>;
	/** The image a line carries (`Otto.readImage`). */
	readonly readImage: (line: string) => Promise<ImageRead>;
	readonly onError: (error: HostError) => void;
	/** Whether the factory can be reached, as the host last said: the `FactoryReach` contract's `reachable`. */
	readonly reach: Reach;
	/** Keep a push subscription (`Push.subscribe`); rejects with a `PluginError` for one Otto refuses. */
	readonly subscribe: (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) => Promise<void>;
	/** Whether a subscription at `endpoint` is kept (`Push.keeps`). */
	readonly keepsPush: (endpoint: string) => Promise<boolean>;
	/** Push the confirmation to every kept subscription (`Push.test`). */
	readonly testPush: () => Promise<void>;
};

/**
 * Whether the factory can be reached, as the host sets it: in memory, with no timer. The host sets it from what it keeps
 * with its sockets (a welcomed bridge, and what that bridge last said), so it is set again when the host starts.
 */
export class Reach {
	#value = false;
	readonly #observers = new Set<(value: boolean) => void>();

	get value(): boolean {
		return this.#value;
	}

	set(value: boolean): void {
		if (value === this.#value) return;
		this.#value = value;
		for (const observer of this.#observers) observer(value);
	}

	/** Follow it as a Chord source: the value now, and each change. */
	observe(observer: { advance(call: WatchCall<boolean>, context: Context): void }, context: Context) {
		const listener = (value: boolean) =>
			observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, context);
		this.#observers.add(listener);
		return { value: this.#value, detach: () => void this.#observers.delete(listener) };
	}
}

/** When the newest part of the Snapshot was taken, or null when it has none. */
export function snapshotAt(snapshot: Readonly<SnapshotValue>): number | null {
	const stamps = [snapshot.status?.at, snapshot.stats?.at, ...snapshot.tickets.map((ticket) => ticket.at)].filter(
		(at): at is number => at !== undefined,
	);
	return stamps.length === 0 ? null : Math.max(...stamps);
}

type Line = { id: string; who: "owner" | "otto"; text: string; image?: boolean };

/** The text parts of a message's content. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: unknown }) => (part?.type === "text" ? String(part.text) : ""))
		.join("");
}

/** A message's time (epoch milliseconds), if it has one. */
const timeOf = (message: unknown) => {
	const timestamp = (message as { timestamp?: unknown } | undefined)?.timestamp;
	return typeof timestamp === "number" ? timestamp : undefined;
};

/**
 * What a line of Otto's (or the answer being written) carries from its run: where the reads behind it came from, and,
 * for the first words of a run that answers a judgment event, the post's headline (the ticket and what happened).
 * `silent` for a Digest's run, whose words aren't shown: the Digest's own line shows the proposal it records.
 */
type Origin = {
	readonly sources: readonly ReadSource[];
	readonly headline?: string;
	readonly judgment?: true;
	readonly silent?: true;
};

/**
 * Where each of Otto's lines comes from (by its entry), and the answer being written (after the newest entry,
 * `live.after`). Read from storage, not from the view's window, which can start mid-run: a line or an answer shows
 * only once its origin is known, so none shows without its label or headline.
 */
type Provenance = {
	readonly lines: ReadonlyMap<EntryId, Origin>;
	readonly live?: { readonly after: EntryId | undefined } & Origin;
};

/**
 * Where the read tools' results of the run that `upTo` is in came from, up to `upTo`, from its input on (the owner's
 * line, or a judgment event); and the judgment event's headline when the run answers one and Otto said nothing in it
 * before (`upTo` itself aside when `own`: it is the line being labelled).
 */
async function runOrigin(conversation: Transcript, upTo: EntryId, own: boolean, context: Context): Promise<Origin> {
	let sources: ReadSource[] = [];
	let spoke = false;
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ maxEntryId: upTo, order: "descending" }, 100, cursor, context);
		for (const entry of page.items) {
			if (isInputEntry(entry)) {
				if (entry.kind === DIGEST_RUN_ENTRY) return { sources, silent: true };
				const headline = judgmentHeadlineOf(entry);
				if (headline === undefined) return { sources };
				// The run answers a judgment event: grounded in its ticket, whatever its reads found.
				return spoke ? { sources, judgment: true } : { sources, headline, judgment: true };
			}
			if (!(own && entry.id === upTo) && isOttoLine(entry)) spoke = true;
			sources = [...readSources(entry), ...sources];
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return { sources };
}

/** A line's text with its Snapshot label; a judgment event's run keeps its words, grounded in the event's ticket. */
const labelledFor = (origin: Origin, text: string, now: number) =>
	labelled(text, origin.sources, now, { grounded: origin.judgment === true });

const isOttoLine = (entry: EntryRecord) => entry.kind === "pi.assistant" && textOf(entry.model?.[0]?.content) !== "";

/**
 * The lines for an entry: the owner's, or Otto's labelled from its reads (and headed, for a judgment event's post), or
 * both for a line Otto answered itself (`/budget`), or Otto's for a line it wrote without the model (a judgment event
 * held for the budget, the budget notice, a Digest with its proposal, a Needs you); none for an entry that is no line (a judgment event included), or
 * whose origin isn't known yet.
 */
function linesOf(entry: EntryRecord, provenance: Provenance, digest: Readonly<DigestValue>): Line[] {
	const command = ownerCommandOf(entry);
	if (command !== undefined) {
		return [
			{ id: String(entry.id), who: "owner", text: command.text },
			{ id: `${entry.id}${COMMAND_REPLY_ID_SUFFIX}`, who: "otto", text: command.reply },
			// The budget notice, when this line first saw the spend at or over the budget.
			...(command.notice === undefined
				? []
				: [{ id: `${entry.id}:notice`, who: "otto" as const, text: command.notice }]),
		];
	}
	const image = imageEntryOf(entry);
	// The note alone: the rest of its message is Otto's framing.
	if (image !== undefined) return [{ id: String(entry.id), who: "owner", text: image.note, image: true }];
	const asked = needsYouOf(entry);
	const written =
		heldJudgmentOf(entry) ??
		budgetNoticeOf(entry) ??
		digestOf(entry, digest) ??
		(asked === undefined ? undefined : needsYouText(asked));
	if (written !== undefined) return [{ id: String(entry.id), who: "otto", text: written }];
	const line = lineOf(entry, provenance);
	return line === undefined ? [] : [line];
}

/** The image an entry's line carries, if any, as the `images` member lists it. */
function lineImagesOf(entry: EntryRecord): LineImage[] {
	const data = imageEntryOf(entry);
	if (data === undefined) return [];
	const { note: _, ...image } = data;
	return [{ line: String(entry.id), ...image }];
}

/** The line for a model's entry, as `linesOf`. */
function lineOf(entry: EntryRecord, provenance: Provenance): Line | undefined {
	const who = entry.kind === "pi.user" ? "owner" : entry.kind === "pi.assistant" ? "otto" : undefined;
	const message = entry.model?.[0];
	if (who === undefined || message === undefined) return undefined;
	const text = textOf(message.content);
	if (who === "owner") return { id: String(entry.id), who, text };
	// A turn that only calls tools (`factory_status`, say) has no words for the owner: its answer is the next turn.
	if (text === "") return undefined;
	const origin = provenance.lines.get(entry.id);
	if (origin === undefined || origin.silent) return undefined;
	const shown = posted(origin.headline, labelledFor(origin, text, timeOf(message) ?? Date.now()));
	return { id: String(entry.id), who, text: shown };
}

/** Otto's lines among the entries: those answering in words. */
const ottoLines = (view: ConversationView) => view.entries.filter(isOttoLine);

/** The open Needs you items of the record, as the Conversation shows them (without when they were asked). */
const openItems = (doc: Readonly<NeedsYouValue>): NeedsYouOpen[] =>
	openNeedsYou(doc as NeedsYouValue).map(({ id, decision, options, reasoning }) => ({
		id,
		decision,
		options,
		reasoning,
	}));

type Live = {
	run?: unknown;
	generation?: { message?: { content?: unknown; timestamp?: unknown } };
	tools?: ReadonlyArray<{ name: string; status: string; output?: string }>;
};

/** The tool calls of the current round that run now: not those still to start, parked (they hold no output) or done. */
const runningTools = (live: Live): RunningTool[] =>
	(live.tools ?? []).filter((slot) => slot.status === "running").map(({ name, output = "" }) => ({ name, output }));

/** Versions 1–4 get text-only images; versions 4 and 5 do not know the dismissed outcome. */
const TEXT_ONLY = { state: { entries: (lines: Line[]) => lines.map(withImageMarker) } };
const LEGACY_ANSWER = { methods: { answerNeedsYou: { result: answerOutcomeV4 } } };
const ACCEPTS = {
	accepts: { 1: TEXT_ONLY, 2: TEXT_ONLY, 3: TEXT_ONLY, 4: { ...TEXT_ONLY, ...LEGACY_ANSWER }, 5: LEGACY_ANSWER },
} as const;

/** A Chord host at Otto's address serving its Conversation. The host takes Chord links with `accept`. */
export async function serveConversation(options: ServeOptions, context: Context): Promise<Host<OttoPrincipal>> {
	const { harness, say } = options;
	// All exist from here on, so the served lines, `needsYou` and the name always have a document to follow.
	await harness.commit(async (tx) => {
		await tx.doc(NeedsYou);
		await tx.doc(Digest);
		await tx.doc(CharacterDoc);
	}, context);
	const facet = defineFacet<OttoPrincipal>((host) => {
		host.serve(
			Conversation,
			(_params, principal, self) => {
				// Images are for those who talk with Otto: the owner's login and the bridge's token.
				const maySay = principal.kind === "owner" || principal.kind === "bridge";
				const sayersOnly = () => {
					if (!maySay) throw forbidden("Only the owner and the bridge may send or read images");
				};
				// pi-durable's view as a Chord source: a frame per commit, partial answers included (every 100 ms).
				const view = self.follow<ConversationView>((observer, ctx) =>
					harness.observeConversation(ROOT_CONVERSATION_ID, observer, ctx, { min: WINDOW }),
				);
				// The Needs you record, followed as it commits: its open items are the `needsYou` member, the calls they would
				// let through `gatedCalls`, and when they were asked `needsYouAsked`.
				const record = self.follow<Readonly<NeedsYouValue>>((observer, ctx) =>
					// Chord's observer records calls of any value; the document's are the record's.
					harness.observeDoc(NeedsYou, observer as Observer<Readonly<NeedsYouValue>>, ctx),
				);
				// The Digest's document: a Digest's line ends with the proposal recorded there, once its run made one.
				const digest = self.follow<Readonly<DigestValue>>((observer, ctx) =>
					harness.observeDoc(Digest, observer as Observer<Readonly<DigestValue>>, ctx),
				);
				const live = (v: ConversationView) => (v.docs["pi.live"] ?? {}) as Live;
				const provenance = self.writable<Provenance>({ lines: new Map() });
				// Each new line of Otto's, and each step of a run, has its reads looked up in storage (a read, no timer).
				self.on(view, async (call, ctx) => {
					const v = call.value;
					const known = provenance.value;
					const missing = ottoLines(v).filter((entry) => !known.lines.has(entry.id));
					const newest = v.entries.at(-1)?.id;
					const running = live(v).run !== undefined;
					const stale = running && (known.live === undefined || known.live.after !== newest);
					if (missing.length === 0 && !stale && (running || known.live === undefined)) return;
					const conversation = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
					if (conversation === undefined) return;
					const lines = new Map<EntryId, Origin>();
					// Only the lines in the window are kept.
					for (const entry of ottoLines(v)) {
						const origin = known.lines.get(entry.id) ?? (await runOrigin(conversation, entry.id, true, ctx));
						lines.set(entry.id, origin);
					}
					const origin: Origin =
						running && newest !== undefined ? await runOrigin(conversation, newest, false, ctx) : { sources: [] };
					provenance.set({ lines, ...(running ? { live: { after: newest, ...origin } } : {}) });
				});
				return {
					entries: self.derive([view, provenance, digest], ([v, p, d]) =>
						v.entries.flatMap((entry) => linesOf(entry, p, d)),
					),
					images: self.derive([view], ([v]) => (maySay ? v.entries.flatMap(lineImagesOf) : [])),
					answering: self.derive([view], ([v]) => live(v).run !== undefined),
					needsYou: self.derive([record], ([r]) => openItems(r)),
					gatedCalls: self.derive([record], ([r]) => openGatedCalls(r as NeedsYouValue)),
					needsYouAsked: self.derive([record], ([r]) => openAsked(r as NeedsYouValue)),
					// As pi-durable commits it, throttled: Chord sends only what each commit added or trimmed.
					runningTools: self.derive([view], ([v]) => runningTools(live(v))),
					// The answer being written carries the label too, from the reads its run made so far: until they are known
					// for the run as it stands, it shows nothing yet.
					answer: self.derive([view, provenance], ([v, p]) => {
						const message = live(v).generation?.message;
						const text = textOf(message?.content);
						if (text === "" || live(v).run === undefined) return text;
						if (p.live === undefined || p.live.after !== v.entries.at(-1)?.id) return "";
						if (p.live.silent) return "";
						return posted(p.live.headline, labelledFor(p.live, text, timeOf(message) ?? Date.now()));
					}),
					say: async ({ text, waitForAnswer }, ctx) => {
						await say(text, waitForAnswer ?? false, ctx);
						return null;
					},
					ask: ({ text }) => options.ask(text),
					answerNeedsYou: (request) => options.answerNeedsYou(request),
					dismissNeedsYou: (request) => options.dismissNeedsYou(request),
					needsYouStatus: ({ needsYou }) => options.needsYouStatus(needsYou),
					sayImage: async (request) => {
						sayersOnly();
						return options.sayImage(request);
					},
					readImage: async ({ line }) => {
						sayersOnly();
						return options.readImage(line);
					},
				};
			},
			ACCEPTS,
		);
	});
	// Whether the factory can be reached, and the Snapshot's time: both pushed by what changes them (the host's sockets,
	// a Snapshot commit), so nothing here wakes the host.
	const reach = defineFacet<OttoPrincipal>((host) => {
		host.serve(FactoryReach, (_params, _principal, self) => {
			const reachable = self.follow<boolean>(async (observer, ctx) => options.reach.observe(observer, ctx));
			const snapshot = self.follow<Readonly<SnapshotValue>>((observer, ctx) =>
				harness.observeDoc(Snapshot, observer, ctx),
			);
			return {
				reachable,
				snapshotAt: self.derive([snapshot], ([value]) => snapshotAt(value)),
			};
		});
	});
	// Push: the VAPID public key and whether a subscription is kept, followed as the push document commits.
	const push = defineFacet<OttoPrincipal>((host) => {
		host.serve(Push, (_params, principal, self) => {
			// Only the owner's own login decides where their notifications go: the bridge's token reads, and is refused.
			const ownerOnly = () => {
				if (principal.kind !== "owner") throw forbidden("Only the owner's login may subscribe to or test pushes");
			};
			const doc = self.follow<Readonly<PushValue>>((observer, ctx) =>
				harness.observeDoc(PushDoc, observer as Observer<Readonly<PushValue>>, ctx),
			);
			return {
				publicKey: self.derive([doc], ([value]) => value.vapid?.publicKey ?? ""),
				subscribed: self.derive([doc], ([value]) => value.subscriptions.length > 0),
				membership: self.derive([doc], ([value]) => membershipDigest(value.subscriptions.map((kept) => kept.endpoint))),
				subscribe: async (subscription) => {
					ownerOnly();
					await options.subscribe(subscription);
					return null;
				},
				keeps: async ({ endpoint }) => {
					ownerOnly();
					return options.keepsPush(endpoint);
				},
				test: async () => {
					ownerOnly();
					await options.testPush();
					return null;
				},
			};
		});
	});
	// Otto's name, followed as the owner's `/character name` commits.
	const character = defineFacet<OttoPrincipal>((host) => {
		host.serve(Character, (_params, _principal, self) => {
			const doc = self.follow<Readonly<CharacterValue>>((observer, ctx) =>
				harness.observeDoc(CharacterDoc, observer as Observer<Readonly<CharacterValue>>, ctx),
			);
			return { name: self.derive([doc], ([value]) => value.name) };
		});
	});
	const host = createHost<OttoPrincipal>({
		address: OttoHost(),
		principal: { kind: "otto" },
		onError: options.onError,
	});
	await host.load(
		[
			{ name: "otto.conversation", facet },
			{ name: "otto.factory_reach", facet: reach },
			{ name: "otto.push", facet: push },
			{ name: "otto.character", facet: character },
		],
		context,
	);
	return host;
}
