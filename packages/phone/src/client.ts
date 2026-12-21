// The phone's Chord link to Otto's object: a client host that holds Otto's Conversation over a dialed link and follows
// its members. It links only while the page asks it to (`link`, while the app is in the foreground; see
// `foreground.ts`) and closes the link when asked (`unlink`), so the object sees the close and can hibernate. While
// linking is wanted it dials again after every drop, with backoff and jitter (Chord doesn't redial a parent link), as
// the bridge's `OttoLink` does; never otherwise. Chord only: no Harness, no Node.
import { createHost, type Host, isChordError, type Link } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { NativeWatchable, Watchable } from "@earendil-works/chord/watch";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { FactoryReach } from "@otto/core/factory-reach";
import type { Session } from "./session.ts";
import type { Line } from "./view.ts";

/**
 * Whether Otto can be reached: linking, linked (the Conversation is live), not (the link closed or never opened, and
 * the phone dials again while it is in the foreground), or not until the owner logs in again (`logged_out`: their
 * Access login ended, so Access refuses every dial; the phone doesn't dial again on its own).
 */
export type Reach = "connecting" | "up" | "down" | "logged_out";

export type PhoneState = {
	readonly reach: Reach;
	/** When `reach` became what it is (ms since the epoch). */
	readonly since: number;
	readonly entries: readonly Line[];
	readonly answering: boolean;
	readonly answer: string;
	/**
	 * Whether Otto reaches the factory, and when Otto's Snapshot was taken (Otto's `FactoryReach`), as Otto last said;
	 * undefined until Otto said it. Live only while `reach` is `up`.
	 */
	readonly factory?: FactoryState;
};

/** Otto's `FactoryReach`: whether the factory can be reached, and when the Snapshot was taken (null: no Snapshot yet). */
export type FactoryState = { readonly reachable: boolean; readonly snapshotAt: number | null };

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
	/** The first wait before dialing again; it doubles per dial that didn't reach Otto, up to `retryMaxMs`, with jitter. */
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
	readonly now?: () => number;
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

/** The phone's copy of Otto's Conversation, and how to say a line to Otto. */
export class PhoneLink {
	readonly #options: PhoneLinkOptions;
	readonly #now: () => number;
	#state: PhoneState;
	#host: Host<OttoPrincipal> | undefined;
	#conversation: ReturnType<Host<OttoPrincipal>["hold"]> | undefined;
	#factoryReach: ReturnType<typeof holdFactoryReach> | undefined;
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

	constructor(options: PhoneLinkOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.#state = { reach: "connecting", since: this.#now(), entries: [], answering: false, answer: "" };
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
		this.#follow(conversation.answering, (answering) => this.#set({ answering }));
		this.#follow(conversation.answer, (answer) => this.#set({ answer }));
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
			throw new SayFailure(
				"unconfirmed",
				isChordError(error, "unavailable") || this.#state.reach !== "up"
					? "the link to Otto dropped before Otto confirmed it"
					: error instanceof Error
						? error.message
						: String(error),
			);
		}
	}

	/** Closes the link, so the object sees it close, and releases the Conversation for good. */
	async close(): Promise<void> {
		if (this.#stopped) return;
		this.unlink();
		this.#stopped = true;
		this.#conversation?.release();
		this.#factoryReach?.release();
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
