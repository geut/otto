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
import { Awareness, type AwarenessValue, awarenessOf, toldKeyOf } from "./awareness.ts";
import { budgetNoticeOf, ownerCommandOf } from "./budget.ts";
import { CharacterDoc, type CharacterValue } from "./character.ts";
import { Character, type CharacterChange, type CharacterOutcome, type CharacterRead } from "./character-contract.ts";
import {
	type AnswerOutcome,
	type AnswerRequest,
	answerOutcomeV4,
	COMMAND_REPLY_ID_SUFFIX,
	Conversation,
	type ConversationLine,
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
	withoutTime,
} from "./conversation.ts";
import { Digest, type DigestValue, digestOf } from "./digest.ts";
import { FactoryActivity } from "./factory-activity.ts";
import { activityOf } from "./factory-groups.ts";
import type { FactoryLink } from "./factory-liveness.ts";
import { FactoryReach } from "./factory-reach.ts";
import { imageEntryOf } from "./image.ts";
import {
	DIGEST_RUN_ENTRY,
	heldJudgmentOf,
	isInputEntry,
	judgmentFooterOf,
	judgmentHeadlineOf,
	posted,
} from "./judgment.ts";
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
	/** How the factory can be reached, as the host last said: for `FactoryReach` and `FactoryActivity`. */
	readonly reach: Reach;
	/** Keep a push subscription (`Push.subscribe`); rejects with a `PluginError` for one Otto refuses. */
	readonly subscribe: (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) => Promise<void>;
	/** Whether a subscription at `endpoint` is kept (`Push.keeps`). */
	readonly keepsPush: (endpoint: string) => Promise<boolean>;
	/** Push the confirmation to every kept subscription (`Push.test`). */
	readonly testPush: () => Promise<void>;
	/** The owner's Character settings (`Otto.characterSettings`). */
	readonly characterSettings: () => Promise<CharacterRead>;
	/** Change the settings named, or none when one is refused (`Otto.updateCharacter`). */
	readonly updateCharacter: (change: CharacterChange) => Promise<CharacterOutcome>;
};

/**
 * How the factory can be reached, as the host sets it: in memory, with no timer. The host sets it from what it keeps
 * with its sockets (a welcomed bridge, and what that bridge last said), so it is set again when the host starts.
 */
export class Reach {
	#value: FactoryLink = { linked: false };
	readonly #observers = new Set<(value: FactoryLink) => void>();

	get value(): FactoryLink {
		return this.#value;
	}

	set(value: FactoryLink): void {
		if (value.linked === this.#value.linked && value.since === this.#value.since) return;
		this.#value = value;
		for (const observer of this.#observers) observer(value);
	}

	/** Follow it as a Chord source: the value now, and each change. */
	observe(observer: { advance(call: WatchCall<FactoryLink>, context: Context): void }, context: Context) {
		const listener = (value: FactoryLink) =>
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

/** A line as an entry gives it, before the entry's time is put on it (`timed`). */
type Line = Omit<ConversationLine, "at">;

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
 * When an entry was recorded (epoch milliseconds): its message's time, or, for one Otto wrote without the model, the `at`
 * in its data. Undefined when it holds neither, as one written before Otto recorded it.
 */
function recordedAt(entry: EntryRecord): number | undefined {
	const at = timeOf(entry.model?.[0]) ?? (entry.data as { at?: unknown } | undefined)?.at;
	return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 ? at : undefined;
}

/** An entry's lines, each with the time the entry was recorded, if it has one. */
function timed(entry: EntryRecord, lines: Line[]): ConversationLine[] {
	const at = recordedAt(entry);
	return at === undefined ? lines : lines.map((line) => ({ ...line, at }));
}

/**
 * What a line of Otto's (or the answer being written) carries from its run: where the reads behind it came from, and,
 * for a run that answers a judgment event, the post's headline (the ticket and what happened), its footer (the next step
 * and the link) and the words Otto wrote in it before (`said`): the whole run is one post.
 * `silent` for a Digest's run, whose words aren't shown: the Digest's own line shows the proposal it records.
 */
type Origin = {
	readonly sources: readonly ReadSource[];
	readonly headline?: string;
	readonly footer?: string;
	readonly judgment?: true;
	readonly said?: readonly string[];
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
 * line, or a judgment event); and, when the run answers a judgment event, its headline, its footer and what Otto said in
 * the run before (`upTo` itself aside when `own`: it is the line being labelled).
 */
async function runOrigin(conversation: Transcript, upTo: EntryId, own: boolean, context: Context): Promise<Origin> {
	let sources: ReadSource[] = [];
	let said: string[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ maxEntryId: upTo, order: "descending" }, 100, cursor, context);
		for (const entry of page.items) {
			if (isInputEntry(entry)) {
				if (entry.kind === DIGEST_RUN_ENTRY) return { sources, silent: true };
				const headline = judgmentHeadlineOf(entry);
				if (headline === undefined) return { sources };
				// The run answers a judgment event: grounded in its ticket, whatever its reads found.
				const footer = judgmentFooterOf(entry);
				return { sources, headline, judgment: true, said, ...(footer === undefined ? {} : { footer }) };
			}
			if (!(own && entry.id === upTo) && isOttoLine(entry)) said = [textOf(entry.model?.[0]?.content), ...said];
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
 * held for the budget, an update about the factory, the budget notice, a Digest with its proposal, a Needs you); none for an entry that is no line (a judgment event included), or
 * whose origin isn't known yet.
 */
function linesOf(
	view: ConversationView,
	index: number,
	entry: EntryRecord,
	provenance: Provenance,
	digest: Readonly<DigestValue>,
): Line[] {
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
		awarenessOf(entry) ??
		budgetNoticeOf(entry) ??
		digestOf(entry, digest) ??
		(asked === undefined ? undefined : needsYouText(asked));
	if (written !== undefined) return [{ id: String(entry.id), who: "otto", text: written }];
	const line = lineOf(view, index, entry, provenance);
	return line === undefined ? [] : [line];
}

/** The image an entry's line carries, if any, as the `images` member lists it. */
function lineImagesOf(entry: EntryRecord): LineImage[] {
	const data = imageEntryOf(entry);
	if (data === undefined) return [];
	const { note: _, ...image } = data;
	return [{ line: String(entry.id), ...image }];
}

/**
 * The lines for a judgment event whose run ended without a word (the model failed or was stopped, or the gate ended the
 * run): its headline, next step and link, which head and end the model's words otherwise.
 */
function wordlessLines(view: ConversationView, index: number): Line[] {
	const entry = view.entries[index];
	const headline = entry === undefined ? undefined : judgmentHeadlineOf(entry);
	if (entry === undefined || headline === undefined) return [];
	const { over, spoke } = restOfRun(view, index);
	if (!over || spoke) return [];
	return [{ id: String(entry.id), who: "otto", text: posted(headline, undefined, judgmentFooterOf(entry)) }];
}

/** The line for a model's entry, as `linesOf`. A judgment event's run has one, at its last words once it is over. */
function lineOf(view: ConversationView, index: number, entry: EntryRecord, provenance: Provenance): Line | undefined {
	const who = entry.kind === "pi.user" ? "owner" : entry.kind === "pi.assistant" ? "otto" : undefined;
	const message = entry.model?.[0];
	if (who === undefined || message === undefined) return undefined;
	const text = textOf(message.content);
	if (who === "owner") return { id: String(entry.id), who, text };
	// A turn that only calls tools (`factory_status`, say) has no words for the owner: its answer is the next turn.
	if (text === "") return undefined;
	const origin = provenance.lines.get(entry.id);
	if (origin === undefined || origin.silent) return undefined;
	if (origin.judgment) {
		const { over, spoke } = restOfRun(view, index);
		if (!over || spoke) return undefined;
	}
	const words = [...(origin.said ?? []), text].join("\n");
	const shown = posted(origin.headline, labelledFor(origin, words, timeOf(message) ?? Date.now()), origin.footer);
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

const live = (view: ConversationView) => (view.docs["pi.live"] ?? {}) as Live;

/**
 * The rest of a run after the entry at `index`: whether the run is over, whether Otto says something in it, and its last words. A run's
 * entries come before the next input, so it is over once there is one, or nothing runs.
 */
function restOfRun(view: ConversationView, index: number): { over: boolean; spoke: boolean; last?: EntryRecord } {
	const after = view.entries.slice(index + 1);
	const next = after.findIndex(isInputEntry);
	const rest = next === -1 ? after : after.slice(0, next);
	const last = rest.findLast(isOttoLine);
	const over = next !== -1 || live(view).run === undefined;
	return { over, spoke: last !== undefined, ...(last === undefined ? {} : { last }) };
}

/**
 * The line each of Otto's posts about the factory shows as, by its key. A judgment event's is at its run's last words, or
 * at the event itself without any, and there is none until the run is over.
 */
function postLines(view: ConversationView): Record<string, string> {
	const lines: Record<string, string> = {};
	for (const [i, entry] of view.entries.entries()) {
		const key = toldKeyOf(entry);
		if (key === undefined) continue;
		const { over, last } = isInputEntry(entry) ? restOfRun(view, i) : { over: true, last: undefined };
		if (over) lines[key] = String((last ?? entry).id);
	}
	return lines;
}

/** The tool calls of the current round that run now: not those still to start, parked (they hold no output) or done. */
const runningTools = ({ tools }: Live): RunningTool[] =>
	(tools ?? []).filter((slot) => slot.status === "running").map(({ name, output = "" }) => ({ name, output }));

/** Versions 1–4 get text-only images; versions 4 and 5 do not know the dismissed outcome; no version before 7 has times. */
const TEXT_ONLY = { state: { entries: (lines: ConversationLine[]) => lines.map(withImageMarker) } };
const UNTIMED = { state: { entries: (lines: ConversationLine[]) => lines.map(withoutTime) } };
const LEGACY_ANSWER = { methods: { answerNeedsYou: { result: answerOutcomeV4 } } };
const ACCEPTS = {
	accepts: {
		1: TEXT_ONLY,
		2: TEXT_ONLY,
		3: TEXT_ONLY,
		4: { ...TEXT_ONLY, ...LEGACY_ANSWER },
		5: { ...UNTIMED, ...LEGACY_ANSWER },
		6: UNTIMED,
	},
} as const;

/** A Chord host at Otto's address serving its Conversation. The host takes Chord links with `accept`. */
export async function serveConversation(options: ServeOptions, context: Context): Promise<Host<OttoPrincipal>> {
	const { harness, say } = options;
	// All exist from here on, so the served lines, `needsYou` and the name always have a document to follow.
	await harness.commit(async (tx) => {
		await tx.doc(NeedsYou);
		await tx.doc(Digest);
		await tx.doc(CharacterDoc);
		await tx.doc(Awareness);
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
						v.entries.flatMap((entry, i) => timed(entry, [...wordlessLines(v, i), ...linesOf(v, i, entry, p, d)])),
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
						if (live(v).run === undefined) return text;
						// A judgment event's run is one post: what it said before a tool call stays above the rest.
						const words = [...(p.live?.said ?? []), ...(text === "" ? [] : [text])].join("\n");
						if (words === "") return "";
						if (p.live === undefined || p.live.after !== v.entries.at(-1)?.id) return "";
						if (p.live.silent) return "";
						// Its footer comes with the settled line: the words above it still grow.
						return posted(p.live.headline, labelledFor(p.live, words, timeOf(message) ?? Date.now()));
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
			const link = self.follow<FactoryLink>(async (observer, ctx) => options.reach.observe(observer, ctx));
			const snapshot = self.follow<Readonly<SnapshotValue>>((observer, ctx) =>
				harness.observeDoc(Snapshot, observer, ctx),
			);
			return {
				reachable: self.derive([link], ([value]) => value.since !== undefined),
				snapshotAt: self.derive([snapshot], ([value]) => snapshotAt(value)),
			};
		});
	});
	// The kept Factory view in groups: pushed as the Snapshot or the tracked items commit, or the host's sockets change.
	const activity = defineFacet<OttoPrincipal>((host) => {
		host.serve(FactoryActivity, (_params, _principal, self) => {
			const link = self.follow<FactoryLink>(async (observer, ctx) => options.reach.observe(observer, ctx));
			const snapshot = self.follow<Readonly<SnapshotValue>>((observer, ctx) =>
				harness.observeDoc(Snapshot, observer, ctx),
			);
			const tracked = self.follow<Readonly<AwarenessValue>>((observer, ctx) =>
				harness.observeDoc(Awareness, observer as Observer<Readonly<AwarenessValue>>, ctx),
			);
			// Twice the Conversation's window: a post in it may be of a run that started before it.
			const view = self.follow<ConversationView>((observer, ctx) =>
				harness.observeConversation(ROOT_CONVERSATION_ID, observer, ctx, { min: 2 * WINDOW }),
			);
			const lines = self.derive([view], ([value]) => postLines(value));
			return {
				activity: self.derive([snapshot, tracked, link, lines], ([value, awareness, reached, posts]) =>
					activityOf(value, awareness, reached, posts),
				),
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
	// Otto's name, followed as each change of it commits, and the owner's Character settings.
	const character = defineFacet<OttoPrincipal>((host) => {
		host.serve(
			Character,
			(_params, principal, self) => {
				// The bridge's token needs the name alone: the rest is the owner's own login's to read and change.
				const ownerOnly = () => {
					if (principal.kind !== "owner") throw forbidden("Only the owner's login may read or change Otto's Character");
				};
				const doc = self.follow<Readonly<CharacterValue>>((observer, ctx) =>
					harness.observeDoc(CharacterDoc, observer as Observer<Readonly<CharacterValue>>, ctx),
				);
				return {
					name: self.derive([doc], ([value]) => value.name),
					settings: async () => {
						ownerOnly();
						return options.characterSettings();
					},
					update: async (change) => {
						ownerOnly();
						return options.updateCharacter(change);
					},
				};
			},
			{ accepts: { 1: {} } },
		);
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
			{ name: "otto.factory_activity", facet: activity },
			{ name: "otto.push", facet: push },
			{ name: "otto.character", facet: character },
		],
		context,
	);
	return host;
}
