// `otto tui`'s Chord link to Otto's object: dialed when the TUI starts, dialed again after every drop (Chord does not
// redial a parent link itself), closed when the TUI exits. It keeps the bridge's own copy of Otto's Conversation and
// whether Otto can be reached, which the bridge's facade serves to the TUI whatever the link does.
import { ChordError, type FollowObserver, type Host, isChordError, type Link } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { NativeWatchable, Watchable } from "@earendil-works/chord/watch";
import { Character, DEFAULT_NAME } from "@otto/core/character";
import { Conversation, withImageMarker } from "@otto/core/conversation";
import type { BridgePrincipal, Reach } from "./v1.ts";
import type { OttoSide, ViewState } from "./v1-server.ts";

/** One dial: the Chord link over a fresh socket to Otto; `closed` settles once that socket closed, for any reason. */
export type Dialed = { readonly link: Link; readonly closed: Promise<void>; close(): void };

export type OttoLinkOptions = {
	readonly dial: () => Dialed;
	/** The first wait before dialing again; it doubles per dial that didn't reach Otto, up to `retryMaxMs`, with jitter. */
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
	readonly now?: () => number;
	/** Each change of whether Otto can be reached. */
	readonly onReach?: (reach: Reach) => void;
	/** A redial that threw (the first dial throws to `start`'s caller instead). */
	readonly onError?: (error: string) => void;
};

const unreachable = (message: string) => new ChordError({ code: "unavailable", message });

const holdCharacter = (host: Host<BridgePrincipal>) => host.hold(Character, {}, context);

/** The bridge's link to Otto while the TUI runs: `start` links, `close` stops for good. */
export class OttoLink implements OttoSide {
	readonly #options: Required<Omit<OttoLinkOptions, "onReach" | "onError">> &
		Pick<OttoLinkOptions, "onReach" | "onError">;
	readonly #observers = new Set<FollowObserver<unknown>>();
	#state: ViewState;
	#host: Host<BridgePrincipal> | undefined;
	#conversation: ReturnType<Host<BridgePrincipal>["hold"]> | undefined;
	#character: ReturnType<typeof holdCharacter> | undefined;
	#dialed: Dialed | undefined;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#attempt = 0;
	#stopped = false;
	#closing: Promise<void> | undefined;

	constructor(options: OttoLinkOptions) {
		this.#options = { retryMinMs: 250, retryMaxMs: 5_000, now: Date.now, ...options };
		this.#state = {
			entries: [],
			answering: false,
			answer: "",
			needsYou: [],
			runningTools: [],
			reach: { state: "connecting", since: this.#options.now() },
			name: DEFAULT_NAME,
		};
	}

	/** Whether Otto can be reached now, and since when. */
	get reach(): Reach {
		return this.#state.reach;
	}

	/**
	 * Holds Otto's Conversation on `host` (the bridge's, loaded) and dials Otto as its parent link. Throws what the first
	 * dial throws (an `OTTO_URL` with an unsupported scheme, say); a later dial that throws is retried.
	 */
	start(host: Host<BridgePrincipal>): void {
		this.#host = host;
		// Held for the TUI's whole run: `loading` until a link binds it and again while Otto can't be reached; Chord holds
		// it again on each new parent link. A member's watch resolves once it is live, so none is awaited here.
		const conversation = host.hold(Conversation, {}, context);
		this.#conversation = conversation;
		this.#follow(conversation.state, (state) => {
			if (state.kind === "live") {
				this.#attempt = 0;
				this.#setReach("up");
			} else if (this.#state.reach.state === "up") this.#setReach("down");
		});
		// The TUI shows text only: a line that carries an image says so in its text.
		this.#follow(conversation.entries, (entries) => this.#set({ entries: entries.map(withImageMarker) }));
		this.#follow(conversation.answering, (answering) => this.#set({ answering }));
		this.#follow(conversation.answer, (answer) => this.#set({ answer }));
		this.#follow(conversation.needsYou, (needsYou) => this.#set({ needsYou }));
		this.#follow(conversation.runningTools, (runningTools) => this.#set({ runningTools }));
		// Held apart from the Conversation: with an object that doesn't serve it the name is the default, and all else works.
		const character = holdCharacter(host);
		this.#character = character;
		this.#follow(character.name, (name) => this.#set({ name }));
		this.#follow(character.state, (state) => {
			// `waiting`: the object linked now doesn't serve the name (one rolled back, say). A drop is `loading` instead, and
			// keeps the last name. Live again with that same name, its member may tell no change: read it.
			if (state.kind === "failed" && state.cause.kind === "waiting") this.#set({ name: DEFAULT_NAME });
			else if (state.kind === "live") this.#set({ name: character.name.value });
		});
		this.#connect(this.#options.dial());
	}

	/** The facade's source (`self.follow`): the bridge's copy of the Conversation, and whether Otto can be reached. */
	readonly view: OttoSide["view"] = async (observer) => {
		this.#observers.add(observer);
		return { value: this.#state, detach: () => void this.#observers.delete(observer) };
	};

	/** Says a line to Otto: a drop rejects any call still waiting for admission or an answer. */
	readonly say: OttoSide["say"] = async (text, waitForAnswer, ctx) => {
		const conversation = this.#conversation;
		if (this.#stopped || conversation === undefined || this.#state.reach.state !== "up") {
			throw unreachable("Otto can't be reached");
		}
		try {
			return await conversation.say({ text, waitForAnswer }, ctx);
		} catch (error) {
			if (isChordError(error, "unavailable") || this.#state.reach.state !== "up") {
				throw unreachable(
					waitForAnswer
						? "Otto can't be reached; answer not confirmed"
						: "the link to Otto dropped before Otto took the line",
				);
			}
			throw error;
		}
	};

	/** Stops dialing, closes the link (letting the object see the close, up to 2 s) and releases the Conversation. */
	close(): Promise<void> {
		this.#closing ??= (async () => {
			this.#stopped = true;
			clearTimeout(this.#retry);
			const dialed = this.#dialed;
			this.#dialed = undefined;
			if (dialed !== undefined) {
				dialed.close();
				// The object hibernates once its last Chord link is gone: let it see this one close.
				await Promise.race([dialed.closed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
			}
			this.#conversation?.release();
			this.#character?.release();
			this.#observers.clear();
		})();
		return this.#closing;
	}

	#follow<T>(source: Watchable<T> | NativeWatchable<T>, apply: (value: T) => void): void {
		type Handle = {
			readonly value: T;
			start(listener: (call: { kind: string; value?: T }) => Promise<void>): void;
			stop(): Promise<unknown>;
		};
		void (source.watch(context) as Promise<Handle>).then(
			(watch) => {
				// Released before its watch resolved (the TUI closed): nothing to follow.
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

	#connect(dialed: Dialed): void {
		this.#dialed = dialed;
		void dialed.closed.then(() => this.#closed(dialed));
		try {
			this.#host?.connect(dialed.link, { principal: { kind: "otto" } }, context);
		} catch (error) {
			dialed.close();
			throw error;
		}
	}

	#closed(dialed: Dialed): void {
		if (dialed !== this.#dialed || this.#stopped) return;
		this.#dialed = undefined;
		this.#setReach("down");
		const { retryMinMs, retryMaxMs } = this.#options;
		const ceiling = Math.min(retryMaxMs, retryMinMs * 2 ** this.#attempt);
		this.#attempt += 1;
		// Jitter, as the bridge's own link does.
		this.#retry = setTimeout(() => this.#redial(), ceiling / 2 + (Math.random() * ceiling) / 2);
	}

	#redial(): void {
		if (this.#stopped) return;
		try {
			this.#connect(this.#options.dial());
		} catch (error) {
			this.#options.onError?.(`dialing Otto failed: ${error instanceof Error ? error.message : String(error)}`);
			// As a dial whose socket closed at once: wait, then dial again.
			const failed: Dialed = { link: undefined as never, closed: Promise.resolve(), close: () => {} };
			this.#dialed = failed;
			this.#closed(failed);
		}
	}

	#setReach(state: Reach["state"]): void {
		if (this.#state.reach.state === state) return;
		// Once down, "connecting" never comes back: Otto stays unreachable until it answers.
		const reach: Reach = { state, since: this.#options.now() };
		this.#set({ reach });
		this.#options.onReach?.(reach);
	}

	#set(change: Partial<ViewState>): void {
		this.#state = { ...this.#state, ...change };
		const value = this.#state;
		for (const observer of this.#observers) {
			observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, context);
		}
	}
}
