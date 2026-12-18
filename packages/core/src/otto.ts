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
	type Wake,
} from "@earendil-works/pi-durable";
import type { OttoPrincipal } from "./conversation.ts";
import { ottoExtension } from "./extension.ts";
import { type FactoryReads, factoryExtension, NO_BRIDGE } from "./factory.ts";
import type { ModelRef } from "./model.ts";
import type { SayId, SayOutcome } from "./protocol.ts";
import { type ServeOptions, serveConversation } from "./serve.ts";
import { labelled, type ReadSource, readSources } from "./snapshot.ts";

const context = BACKGROUND_CONTEXT;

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
};

/** Otto over one Harness: the Conversation with its owner. */
export class Otto {
	readonly #harness: Harness;
	readonly #wakeHost: (wake: Wake) => Promise<void>;
	readonly #root: Conversation;

	private constructor(harness: Harness, root: Conversation, wakeHost: (wake: Wake) => Promise<void>) {
		this.#harness = harness;
		this.#root = root;
		this.#wakeHost = wakeHost;
	}

	/**
	 * Open Otto on its storage, and continue what a lost process left: an unfinished run, due sleeps. The host's
	 * wake-up is armed before anything runs.
	 */
	static async open(options: OttoOptions): Promise<Otto> {
		const registry = createRegistry();
		registry.install(ottoExtension);
		registry.install(factoryExtension(options.factory ?? NO_BRIDGE));
		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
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
		harness.resume();
		return new Otto(harness, root, options.wakeHost);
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
		await this.#wakeHost({ ...this.#harness.wake(), active: true });
		const submission = await this.#root.submit({ type: "input", content: text, requestId: `say:${sayId}` }, context);
		const settled = await submission.wait(context);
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
			for (const entry of page.items) sources.push(...readSources(entry));
			cursor = page.next;
		} while (cursor !== undefined);
		return sources;
	}

	/**
	 * A Chord host serving Otto's Conversation (`Conversation` in `./conversation.ts`): the host accepts Chord links. Its
	 * says go to the same root Conversation as `say`, behind a running answer.
	 */
	serveConversation(options: Pick<ServeOptions, "onError">): Promise<Host<OttoPrincipal>> {
		return serveConversation(
			{
				harness: this.#harness,
				say: (text, waitForAnswer, ctx) => this.#sayOverChord(text, waitForAnswer, ctx),
				onError: options.onError,
			},
			context,
		);
	}

	async #sayOverChord(text: string, waitForAnswer: boolean, ctx: Context): Promise<void> {
		await this.#wakeHost({ ...this.#harness.wake(), active: true });
		// No requestId: a Chord call is not resent, so each one is a new line (and never collides with `say:<sayId>`).
		const submission = await this.#root.submit({ type: "input", content: text }, ctx);
		if (!waitForAnswer) return;
		const settled = await submission.wait(ctx);
		if (settled.status === "unanswered") {
			throw new PluginError("unanswered", `Otto did not answer: ${settled.reason}`);
		}
	}

	async close(): Promise<void> {
		await this.#harness.close(context);
	}
}
