// The phone's Chord link to Otto's object: a client host that holds Otto's Conversation over a dialed link and follows
// its members. It links only while the page asks it to (`link`, while the app is in the foreground; see
// `foreground.ts`) and closes the link when asked (`unlink`), so the object sees the close and can hibernate. While
// linking is wanted it dials again after every drop, with backoff and jitter (Chord doesn't redial a parent link), as
// the bridge's `OttoLink` does; never otherwise. Chord only: no Harness, no Node.
import { createHost, type Host, isChordError, type Link } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { NativeWatchable, Watchable } from "@earendil-works/chord/watch";
import {
	Character,
	type CharacterChange,
	type CharacterOutcome,
	type CharacterRead,
	DEFAULT_NAME,
} from "@otto/core/character";
import {
	type AnswerOutcome,
	Conversation,
	type Dismissal,
	type ImageOutcome,
	type ImageRead,
	type ImageType,
	type LineImage,
	type NeedsYouAsked,
	type NeedsYouOpen,
	type NeedsYouStatus,
	type OpenGatedCall,
	type OttoPrincipal,
	type RunningTool,
} from "@otto/core/conversation";
import { type Activity, FactoryActivity } from "@otto/core/factory-activity";
import { FactoryReach } from "@otto/core/factory-reach";
import { Push } from "@otto/core/push";
import type { Session } from "./session.ts";
import type { Line } from "./view.ts";

/**
 * Whether Otto can be reached: linking, linked (the Conversation is live), not (the link closed or never opened, and
 * the phone dials again while it is in the foreground), or not until the owner logs in again (`logged_out`: their
 * Access login ended, so Access refuses every dial; the phone doesn't dial again on its own).
 */
export type Reach = "connecting" | "up" | "down" | "logged_out";

/** One open Needs you: `call` is the whole gated call its option 1 lets through, when it was raised for one. */
export type OpenNeedsYou = Readonly<NeedsYouOpen> & {
	readonly call?: { readonly tool: string; readonly args: string };
	/** When Otto asked it (ms since the epoch, Otto's clock). */
	readonly askedAt: number;
};

export type PhoneState = {
	/** Otto's name (Otto's `Character`), as Otto last said; "Otto" until it said one. */
	readonly name: string;
	readonly reach: Reach;
	/** When `reach` became what it is (ms since the epoch). */
	readonly since: number;
	readonly entries: readonly Line[];
	/** The image each of the owner's lines in `entries` carries, for those that carry one. */
	readonly images: readonly LineImage[];
	readonly answering: boolean;
	readonly answer: string;
	/** The tools Otto is running, with their output so far; empty when none runs. */
	readonly runningTools: readonly RunningTool[];
	/** The open Needs you items, oldest first, as Otto last said; undefined until Otto said them, their gated calls and when they were asked. */
	readonly needsYou?: readonly OpenNeedsYou[];
	/**
	 * Whether Otto reaches the factory, and when Otto's Snapshot was taken (Otto's `FactoryReach`), as Otto last said;
	 * undefined until Otto said it. Live only while `reach` is `up`.
	 */
	readonly factory?: FactoryState;
	/** Otto's `FactoryActivity`, as Otto last said it; undefined until Otto said it. */
	readonly activity?: ActivityState;
	/**
	 * Otto's push notifications (Otto's `Push`): the VAPID key a browser subscribes with, and whether Otto keeps a
	 * subscription; undefined until Otto said both. Live only while `reach` is `up`.
	 */
	readonly push?: PushState;
};

/** Otto's `Push`: its VAPID public key (base64url), and whether it keeps at least one push subscription. */
export type PushState = {
	readonly publicKey: string;
	readonly subscribed: boolean;
	/** A digest of the kept subscriptions: it changes whenever one is kept or dropped (see `Push.membership`). */
	readonly membership: string;
};

/** A push subscription as `PushSubscription.toJSON()` gives it: its endpoint and keys. */
export type PushSubscriptionJson = {
	readonly endpoint: string;
	readonly keys: { readonly p256dh: string; readonly auth: string };
};

/** Otto's `FactoryReach`: whether the factory can be reached, and when the Snapshot was taken (null: no Snapshot yet). */
export type FactoryState = { readonly reachable: boolean; readonly snapshotAt: number | null };

/** Otto's Factory activity: `live` while Otto serves it now; else `value` is the last one the phone had, kept. */
export type ActivityState = { readonly value: Activity; readonly live: boolean };

export type PhoneLinkOptions = {
	/** Opens the Chord link to Otto's object. */
	readonly dial: () => Link;
	/** Every change of the state. */
	readonly onChange: (state: PhoneState) => void;
	readonly onError?: (error: unknown) => void;
	/**
	 * Whether the owner's Access login holds, asked after each drop while linking is wanted (a browser WebSocket refused
	 * by Access shows no status). Without it, every drop is taken as Otto out of reach.
	 */
	readonly session?: () => Promise<Session>;
	/** How long a session check may take before its answer is taken as `unknown` (Otto out of reach): 5 s by default. */
	readonly sessionTimeoutMs?: number;
	/** How long to wait for Otto's word on a change of the Character settings (default 15 s). */
	readonly saveTimeoutMs?: number;
	/** The first wait before dialing again; it doubles per dial that didn't reach Otto, up to `retryMaxMs`, with jitter. */
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
	readonly now?: () => number;
};

/** One image to say to Otto, with the owner's note (empty without one), under the request ID all its sends share. */
export type SayImage = {
	readonly bytes: Uint8Array;
	readonly type: ImageType;
	readonly note: string;
	readonly requestId: string;
};

/** What became of a line said to Otto that wasn't answered (see `PhoneLink.say`). */
export type SayOutcome = "not_sent" | "unanswered" | "unconfirmed";

/** A say that wasn't answered: `outcome` says whether Otto took the line, didn't, or may have. */
export class SayFailure extends Error {
	readonly outcome: SayOutcome;

	constructor(outcome: SayOutcome, message: string) {
		super(message);
		this.name = "SayFailure";
		this.outcome = outcome;
	}
}

/**
 * An answer to a Needs you, or a dismissal, with no outcome from Otto: it never left the phone (`not_sent`), or it went
 * out and Otto may have recorded it (`unconfirmed`).
 */
export class AnswerFailure extends Error {
	readonly outcome: "not_sent" | "unconfirmed";

	constructor(outcome: "not_sent" | "unconfirmed", message: string) {
		super(message);
		this.name = "AnswerFailure";
		this.outcome = outcome;
	}
}

/**
 * A change of the Character settings with no outcome from Otto: it never left the phone (`not_sent`), or it went out and
 * Otto may have saved it (`unconfirmed`).
 */
export class SaveFailure extends Error {
	readonly outcome: "not_sent" | "unconfirmed";

	constructor(outcome: "not_sent" | "unconfirmed", message: string) {
		super(message);
		this.name = "SaveFailure";
		this.outcome = outcome;
	}
}

/** The phone's copy of Otto's Conversation, and how to say a line to Otto. */
export class PhoneLink {
	readonly #options: PhoneLinkOptions;
	readonly #now: () => number;
	#state: PhoneState;
	#host: Host<OttoPrincipal> | undefined;
	#conversation: ReturnType<Host<OttoPrincipal>["hold"]> | undefined;
	#factoryReach: ReturnType<typeof holdFactoryReach> | undefined;
	#factoryActivity: ReturnType<typeof holdFactoryActivity> | undefined;
	#push: ReturnType<typeof holdPush> | undefined;
	#character: ReturnType<typeof holdCharacter> | undefined;
	/** The open (or opening) link, if any. */
	#link: Link | undefined;
	/** Whether the page wants the link (the app is in the foreground). */
	#wanted = false;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#attempt = 0;
	/** When Otto was found unreachable while the page wanted the link, until the Conversation is live again. */
	#outage: number | undefined;
	/** Counts drops, so a session check that a newer drop or link overtook is ignored. */
	#drops = 0;
	#stopped = false;
	/** The request ID of each answer sent and not confirmed, by its Needs you and answer: sent again, it keeps its ID. */
	readonly #answers = new Map<string, string>();

	constructor(options: PhoneLinkOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.#state = {
			name: DEFAULT_NAME,
			reach: "connecting",
			since: this.#now(),
			entries: [],
			images: [],
			answering: false,
			answer: "",
			runningTools: [],
		};
	}

	get state(): PhoneState {
		return this.#state;
	}

	/** Whether a link is open or opening now. */
	get linked(): boolean {
		return this.#link !== undefined;
	}

	/** Holds the Conversation; dials Otto once `link` asks for it (or at once, if it already did). */
	async start(): Promise<void> {
		const host = createHost<OttoPrincipal>({ onError: (error) => this.#options.onError?.(error) });
		await host.load([], context);
		if (this.#stopped) {
			await host.close(context);
			return;
		}
		const conversation = host.hold(Conversation, {}, context);
		this.#conversation = conversation;
		this.#follow(conversation.state, (state) => {
			if (state.kind === "live" && this.#link !== undefined) {
				this.#attempt = 0;
				this.#outage = undefined;
				this.#setReach("up");
			} else if (state.kind !== "live" && this.#state.reach === "up") this.#setReach("down");
		});
		this.#follow(conversation.entries, (entries) => this.#set({ entries }));
		this.#follow(conversation.images, (images) => this.#set({ images }));
		this.#follow(conversation.answering, (answering) => this.#set({ answering }));
		this.#follow(conversation.answer, (answer) => this.#set({ answer }));
		let calls: readonly OpenGatedCall[] | undefined;
		let asked: readonly NeedsYouAsked[] | undefined;
		let items: readonly NeedsYouOpen[] | undefined;
		const itemsKnown = () => {
			if (calls === undefined || asked === undefined || items === undefined) return;
			const byId = new Map(calls.map(({ needsYou, tool, args }) => [needsYou, { tool, args }]));
			const askedAt = new Map(asked.map(({ needsYou, at }) => [needsYou, at]));
			// The members of one change may come one after the other: they are taken together.
			if (!items.every(({ id }) => askedAt.has(id))) return;
			this.#set({
				needsYou: items.map((each) => {
					const item = { ...each, askedAt: askedAt.get(each.id) as number };
					const call = byId.get(item.id);
					return call === undefined ? item : { ...item, call };
				}),
			});
		};
		this.#follow(conversation.gatedCalls, (value) => {
			calls = value;
			itemsKnown();
		});
		this.#follow(conversation.needsYouAsked, (value) => {
			asked = value;
			itemsKnown();
		});
		this.#follow(conversation.needsYou, (value) => {
			items = value;
			itemsKnown();
		});
		this.#follow(conversation.runningTools, (runningTools) => this.#set({ runningTools }));
		// Held beside the Conversation, on the same link: live whenever the Conversation is.
		const factory = holdFactoryReach(host);
		this.#factoryReach = factory;
		let reachable: boolean | undefined;
		let snapshotAt: number | null | undefined;
		const known = () => {
			if (reachable !== undefined && snapshotAt !== undefined) this.#set({ factory: { reachable, snapshotAt } });
		};
		this.#follow(factory.reachable, (value) => {
			reachable = value;
			known();
		});
		this.#follow(factory.snapshotAt, (value) => {
			snapshotAt = value;
			known();
		});
		// And the factory's activity, whose last value is kept across a drop, as not live.
		const activity = holdFactoryActivity(host);
		this.#factoryActivity = activity;
		let activityLive = false;
		let activityValue: Activity | undefined;
		const activityKnown = () => {
			if (activityValue !== undefined) this.#set({ activity: { value: activityValue, live: activityLive } });
		};
		this.#follow(activity.state, ({ kind }) => {
			activityLive = kind === "live";
			activityKnown();
		});
		this.#follow(activity.activity, (value) => {
			activityValue = value;
			activityKnown();
		});
		// Push too, on the same link.
		const push = holdPush(host);
		this.#push = push;
		let publicKey: string | undefined;
		let subscribed: boolean | undefined;
		let membership: string | undefined;
		const pushKnown = () => {
			if (publicKey !== undefined && subscribed !== undefined && membership !== undefined) {
				this.#set({ push: { publicKey, subscribed, membership } });
			}
		};
		this.#follow(push.publicKey, (value) => {
			publicKey = value;
			pushKnown();
		});
		this.#follow(push.subscribed, (value) => {
			subscribed = value;
			pushKnown();
		});
		this.#follow(push.membership, (value) => {
			membership = value;
			pushKnown();
		});
		// And Otto's name: an object that doesn't serve it leaves the default.
		const character = holdCharacter(host);
		this.#character = character;
		this.#follow(character.name, (name) => this.#set({ name }));
		this.#host = host;
		if (this.#wanted) this.#dial();
	}

	/** Links to Otto now, unless linked already, and links again after every drop until `unlink`. */
	link(): void {
		if (this.#stopped || this.#wanted) return;
		this.#wanted = true;
		this.#attempt = 0;
		// An outage that began before the app was hidden goes on until Otto is live again: still down since then. A login
		// that ended is still ended until a dial gets through (the owner may have logged in again elsewhere).
		if (this.#link === undefined && this.#state.reach !== "logged_out") {
			if (this.#outage === undefined) this.#setReach("connecting");
			else this.#setReach("down", this.#outage);
		}
		if (this.#host !== undefined && this.#link === undefined) this.#dial();
	}

	/** Closes the link, so the object sees it close, and dials no more until `link`. */
	unlink(): void {
		this.#wanted = false;
		clearTimeout(this.#retry);
		this.#retry = undefined;
		this.#link?.close();
	}

	/**
	 * Says a line to Otto and waits for Otto's answer to this exact submission. Resolves once Otto answered it; rejects
	 * with why not, as a `SayFailure`:
	 * - `not_sent`: Otto couldn't be reached, so the line never left the phone;
	 * - `unanswered`: Otto took the line and did not answer it (the model failed, say);
	 * - `unconfirmed`: the line went out but the link dropped before Otto's answer. Otto may have taken it (and may still
	 *   answer it), even if it isn't in the Conversation yet: a line said while Otto answers is queued until then.
	 */
	async say(text: string): Promise<void> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new SayFailure("not_sent", "Otto can't be reached");
		}
		try {
			await conversation.say({ text, waitForAnswer: true }, context);
		} catch (error) {
			// Otto's own refusal of this submission (a plugin error, not Chord's): it took the line and didn't answer.
			if ((error as { code?: unknown } | null)?.code === "unanswered") {
				throw new SayFailure("unanswered", error instanceof Error ? error.message : String(error));
			}
			throw new SayFailure("unconfirmed", this.#unconfirmed(error));
		}
	}

	/**
	 * Says one image to Otto, and resolves to what Otto says it came to: `said` once Otto stored it (not once it is
	 * answered), or why Otto doesn't take it. Rejects with a `SayFailure` when Otto didn't say: `not_sent`, or
	 * `unconfirmed`, as `say`. Said again after that under the same request ID, Otto gives its first outcome and never
	 * takes the image twice.
	 */
	async sayImage({ bytes, type, note, requestId }: SayImage): Promise<ImageOutcome> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new SayFailure("not_sent", "Otto can't be reached");
		}
		const request = { image: bytes, type, requestId, ...(note === "" ? {} : { note }) };
		try {
			return await conversation.sayImage(request, context);
		} catch (error) {
			throw new SayFailure("unconfirmed", this.#unconfirmed(error));
		}
	}

	/** The image the Conversation's line `line` carries, as Otto keeps it. Rejects when Otto can't be reached. */
	async readImage(line: string): Promise<ImageRead> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new Error("Otto can't be reached");
		}
		return conversation.readImage({ line }, context);
	}

	/** Why Otto didn't confirm a call that went out and failed with `error`. */
	#unconfirmed(error: unknown): string {
		if (isChordError(error, "unavailable") || this.#state.reach !== "up") {
			return "the link to Otto dropped before Otto confirmed it";
		}
		return error instanceof Error ? error.message : String(error);
	}

	/**
	 * Answers the Needs you `id` with an option's number (1-based) or the owner's own words, and resolves to what Otto
	 * says it came to. Rejects with an `AnswerFailure` when Otto didn't say. The same answer again after that goes under
	 * the same request ID, so Otto gives its first outcome and never records it twice.
	 */
	async answer(id: string, answer: string): Promise<AnswerOutcome> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new AnswerFailure("not_sent", "Otto can't be reached");
		}
		const key = JSON.stringify([id, answer]);
		const requestId = this.#answers.get(key) ?? crypto.randomUUID();
		this.#answers.set(key, requestId);
		try {
			const outcome = await conversation.answerNeedsYou({ needsYou: id, answer, requestId }, context);
			this.#answers.delete(key);
			return outcome;
		} catch (error) {
			throw new AnswerFailure("unconfirmed", this.#unconfirmed(error));
		}
	}

	/**
	 * Dismisses the Needs you items `ids`, exactly these, and resolves to what Otto says each came to. Rejects with an
	 * `AnswerFailure` when Otto didn't say. Made again with the same `requestId` after that, it gets the first results and
	 * dismisses nothing twice.
	 */
	async dismiss(ids: readonly string[], requestId: string): Promise<Dismissal[]> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new AnswerFailure("not_sent", "Otto can't be reached");
		}
		try {
			return await conversation.dismissNeedsYou({ needsYou: [...ids], requestId }, context);
		} catch (error) {
			throw new AnswerFailure("unconfirmed", this.#unconfirmed(error));
		}
	}

	/** Where each of the Needs you items `ids` stands, as Otto says, whatever lines are shown. Rejects when Otto can't. */
	async needsYouStatus(ids: readonly string[]): Promise<NeedsYouStatus[]> {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach !== "up") {
			throw new Error("Otto can't be reached");
		}
		return conversation.needsYouStatus({ needsYou: [...ids] }, context);
	}

	/**
	 * Gives Otto this browser's push subscription to keep, then asks Otto for a confirmation push. Rejects when Otto
	 * can't be reached or refuses the subscription.
	 */
	async turnOnPush(subscription: PushSubscriptionJson): Promise<void> {
		const push = this.#push;
		if (this.#stopped || push === undefined || this.#state.reach !== "up") throw new Error("Otto can't be reached");
		await push.subscribe({ endpoint: subscription.endpoint, keys: subscription.keys }, context);
		await push.test(context);
	}

	/**
	 * Whether Otto keeps the push subscription at `endpoint`: this browser's own, so the app says notifications are on
	 * only while Otto still pushes to it (Otto drops one its push service says is gone). Rejects when Otto can't be
	 * reached.
	 */
	async keepsPush(endpoint: string): Promise<boolean> {
		const push = this.#push;
		if (this.#stopped || push === undefined || this.#state.reach !== "up") throw new Error("Otto can't be reached");
		return push.keeps({ endpoint }, context);
	}

	/** Otto's Character settings as stored now, and what each Dial's bands mean. Rejects when Otto can't be reached. */
	async characterSettings(): Promise<CharacterRead> {
		const character = this.#character;
		if (this.#stopped || character === undefined || this.#state.reach !== "up") {
			throw new Error("Otto can't be reached");
		}
		return character.settings({}, context);
	}

	/**
	 * Changes the Character settings `change` carries, and resolves to what Otto says it came to: the settings as saved, or
	 * why Otto refuses them. Rejects with a `SaveFailure` when Otto didn't say. It sets values, so the same change can be
	 * made again after that.
	 */
	async updateCharacter(change: CharacterChange): Promise<CharacterOutcome> {
		const character = this.#character;
		if (this.#stopped || character === undefined || this.#state.reach !== "up") {
			throw new SaveFailure("not_sent", "Otto can't be reached");
		}
		// A link can stay open with nothing coming over it.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new SaveFailure("unconfirmed", "Otto didn't answer in time")),
				this.#options.saveTimeoutMs ?? 15_000,
			);
		});
		try {
			return await Promise.race([character.update(change, context), timeout]);
		} catch (error) {
			throw error instanceof SaveFailure ? error : new SaveFailure("unconfirmed", this.#unconfirmed(error));
		} finally {
			clearTimeout(timer);
		}
	}

	/** Closes the link, so the object sees it close, and releases the Conversation for good. */
	async close(): Promise<void> {
		if (this.#stopped) return;
		this.unlink();
		this.#stopped = true;
		this.#conversation?.release();
		this.#factoryReach?.release();
		this.#factoryActivity?.release();
		this.#push?.release();
		this.#character?.release();
		await this.#host?.close(context);
	}

	#follow<T>(source: Watchable<T> | NativeWatchable<T>, apply: (value: T) => void): void {
		type Handle = {
			readonly value: T;
			start(listener: (call: { kind: string; value?: T }) => Promise<void>): void;
			stop(): Promise<unknown>;
		};
		void (source.watch(context) as Promise<Handle>).then(
			(watch) => {
				if (this.#stopped) return void watch.stop();
				// A watch starts at its value; its listener gets only what changes after.
				apply(watch.value);
				watch.start(async (call) => {
					if (call.kind === "value" && !this.#stopped) apply(call.value as T);
				});
			},
			() => {},
		);
	}

	#dial(): void {
		clearTimeout(this.#retry);
		this.#retry = undefined;
		const host = this.#host;
		if (host === undefined || this.#stopped || !this.#wanted || this.#link !== undefined) return;
		let link: Link;
		try {
			link = this.#options.dial();
		} catch (error) {
			this.#options.onError?.(error);
			this.#dropped();
			return;
		}
		const own = withClose(link, () => {
			if (this.#link !== own) return;
			this.#link = undefined;
			this.#dropped();
		});
		this.#link = own;
		try {
			// Seen before Chord takes the link's one close listener: the link is wrapped so both hear it.
			host.connect(own, { principal: { kind: "otto" } }, context);
		} catch (error) {
			this.#options.onError?.(error);
			own.close();
		}
	}

	/** The link closed, or a dial failed: Otto can't be reached; dial again later while the page wants the link. */
	#dropped(): void {
		const drop = ++this.#drops;
		// Closed on purpose (the app hidden) is no outage; a drop while wanted starts one, unless one goes on already.
		if (this.#wanted) this.#outage ??= this.#now();
		if (this.#state.reach !== "logged_out") this.#setReach("down", this.#outage);
		if (this.#stopped || !this.#wanted) return;
		const { session } = this.#options;
		if (session === undefined) {
			this.#redial();
			return;
		}
		// Ended login or Otto down? A refused WebSocket doesn't say, so ask Access: an ended login waits for the owner. A
		// check that doesn't answer in time is `unknown`, so a stalled request never holds the redial back.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<Session>((resolve) => {
			timer = setTimeout(() => resolve("unknown"), this.#options.sessionTimeoutMs ?? 5_000);
		});
		void Promise.race([new Promise<Session>((resolve) => resolve(session())), timeout])
			.finally(() => clearTimeout(timer))
			.then(
				(answer) => {
					if (drop !== this.#drops || this.#stopped || !this.#wanted || this.#link !== undefined) return;
					if (answer === "ended") {
						this.#setReach("logged_out");
						return;
					}
					if (this.#state.reach === "logged_out") this.#setReach("down", this.#outage);
					this.#redial();
				},
				() => {
					if (drop === this.#drops && !this.#stopped && this.#wanted && this.#link === undefined) this.#redial();
				},
			);
	}

	/** Dials again later, with backoff and jitter. */
	#redial(): void {
		const { retryMinMs = 250, retryMaxMs = 5_000 } = this.#options;
		const ceiling = Math.min(retryMaxMs, retryMinMs * 2 ** this.#attempt);
		this.#attempt += 1;
		clearTimeout(this.#retry);
		this.#retry = setTimeout(() => this.#dial(), ceiling / 2 + (Math.random() * ceiling) / 2);
	}

	/** `reach` since `since` (now unless given); a reach that doesn't change keeps its time unless `since` is given. */
	#setReach(reach: Reach, since?: number): void {
		if (this.#state.reach === reach && (since === undefined || this.#state.since === since)) return;
		this.#set({ reach, since: since ?? this.#now() });
	}

	#set(change: Partial<PhoneState>): void {
		if (this.#stopped) return;
		this.#state = { ...this.#state, ...change };
		this.#options.onChange(this.#state);
	}
}

const holdFactoryReach = (host: Host<OttoPrincipal>) => host.hold(FactoryReach, {}, context);
const holdFactoryActivity = (host: Host<OttoPrincipal>) => host.hold(FactoryActivity, {}, context);
const holdPush = (host: Host<OttoPrincipal>) => host.hold(Push, {}, context);
const holdCharacter = (host: Host<OttoPrincipal>) => host.hold(Character, {}, context);

/** `link`, also telling `closed` when it closes. */
function withClose(link: Link, closed: () => void): Link {
	return {
		send: (message) => link.send(message),
		onMessage: (listener) => link.onMessage(listener),
		close: () => link.close(),
		onClose: (listener) =>
			link.onClose(() => {
				closed();
				listener();
			}),
	};
}

/** Otto's Chord endpoint on the page's own origin: `wss://<host>/chord` (or `ws:` on plain http, in local dev). */
export function chordUrl(location: { readonly protocol: string; readonly host: string }): string {
	return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/chord`;
}
