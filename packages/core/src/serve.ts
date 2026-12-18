// Otto's side of the Chord Conversation: the contract's object over the Harness's root Conversation view.
import { createHost, defineFacet, type Host, type HostError } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationView,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	ROOT_CONVERSATION_ID,
	type Conversation as Transcript,
} from "@earendil-works/pi-durable";
import { Conversation, OttoHost, type OttoPrincipal } from "./conversation.ts";
import { labelled, type ReadSource, readSources } from "./snapshot.ts";

/** How many of the newest entries the served Conversation holds at least (the view's window). */
const WINDOW = 50;

export type ServeOptions = {
	readonly harness: Harness;
	/** Say a line to the root Conversation, optionally waiting for its own answer. */
	readonly say: (text: string, waitForAnswer: boolean, context: Context) => Promise<void>;
	readonly onError: (error: HostError) => void;
};

type Line = { id: string; who: "owner" | "otto"; text: string };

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
 * Where the reads behind each of Otto's lines came from (by its entry), and those of the answer being written (after
 * the newest entry, `liveAfter`). Read from storage, not from the view's window, which can start mid-run: a line or an
 * answer shows only once its reads are known, so none shows without its label.
 */
type Provenance = {
	readonly lines: ReadonlyMap<EntryId, readonly ReadSource[]>;
	readonly live?: { readonly after: EntryId | undefined; readonly sources: readonly ReadSource[] };
};

/** Where the read tools' results of the run that `upTo` is in came from, up to `upTo`, from the owner's line on. */
async function runSources(conversation: Transcript, upTo: EntryId, context: Context): Promise<ReadSource[]> {
	let sources: ReadSource[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ maxEntryId: upTo, order: "descending" }, 100, cursor, context);
		for (const entry of page.items) {
			if (entry.kind === "pi.user") return sources;
			sources = [...readSources(entry), ...sources];
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return sources;
}

/** Otto's line for an entry, labelled from its reads; undefined for an entry that is no line, or whose reads aren't known yet. */
function lineOf(entry: EntryRecord, provenance: Provenance): Line | undefined {
	const who = entry.kind === "pi.user" ? "owner" : entry.kind === "pi.assistant" ? "otto" : undefined;
	const message = entry.model?.[0];
	if (who === undefined || message === undefined) return undefined;
	const text = textOf(message.content);
	if (who === "owner") return { id: String(entry.id), who, text };
	// A turn that only calls tools (`factory_status`, say) has no words for the owner: its answer is the next turn.
	if (text === "") return undefined;
	const sources = provenance.lines.get(entry.id);
	if (sources === undefined) return undefined;
	return { id: String(entry.id), who, text: labelled(text, sources, timeOf(message) ?? Date.now()) };
}

/** Otto's lines among the entries: those answering in words. */
const ottoLines = (view: ConversationView) =>
	view.entries.filter((entry) => entry.kind === "pi.assistant" && textOf(entry.model?.[0]?.content) !== "");

type Live = { run?: unknown; generation?: { message?: { content?: unknown; timestamp?: unknown } } };

/** A Chord host at Otto's address serving its Conversation. The host takes Chord links with `accept`. */
export async function serveConversation(options: ServeOptions, context: Context): Promise<Host<OttoPrincipal>> {
	const { harness, say } = options;
	const facet = defineFacet<OttoPrincipal>((host) => {
		host.serve(Conversation, (_params, _principal, self) => {
			// pi-durable's view as a Chord source: a frame per commit, partial answers included (every 100 ms).
			const view = self.follow<ConversationView>((observer, ctx) =>
				harness.observeConversation(ROOT_CONVERSATION_ID, observer, ctx, { min: WINDOW }),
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
				const lines = new Map<EntryId, readonly ReadSource[]>();
				// Only the lines in the window are kept.
				for (const entry of ottoLines(v)) {
					const sources = known.lines.get(entry.id) ?? (await runSources(conversation, entry.id, ctx));
					lines.set(entry.id, sources);
				}
				const sources = running && newest !== undefined ? await runSources(conversation, newest, ctx) : [];
				provenance.set({ lines, ...(running ? { live: { after: newest, sources } } : {}) });
			});
			return {
				entries: self.derive([view, provenance], ([v, p]) => v.entries.flatMap((entry) => lineOf(entry, p) ?? [])),
				answering: self.derive([view], ([v]) => live(v).run !== undefined),
				// The answer being written carries the label too, from the reads its run made so far: until they are known
				// for the run as it stands, it shows nothing yet.
				answer: self.derive([view, provenance], ([v, p]) => {
					const message = live(v).generation?.message;
					const text = textOf(message?.content);
					if (text === "" || live(v).run === undefined) return text;
					if (p.live === undefined || p.live.after !== v.entries.at(-1)?.id) return "";
					return labelled(text, p.live.sources, timeOf(message) ?? Date.now());
				}),
				say: async ({ text, waitForAnswer }, ctx) => {
					await say(text, waitForAnswer ?? false, ctx);
					return null;
				},
			};
		});
	});
	const host = createHost<OttoPrincipal>({
		address: OttoHost(),
		principal: { kind: "otto" },
		onError: options.onError,
	});
	await host.load([{ name: "otto.conversation", facet }], context);
	return host;
}
