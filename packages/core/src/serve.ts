// Otto's side of the Chord Conversation: the contract's object over the Harness's root Conversation view.
import { createHost, defineFacet, type Host, type HostError } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationView,
	type EntryRecord,
	type Harness,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { Conversation, OttoHost, type OttoPrincipal } from "./conversation.ts";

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

function lineOf(entry: EntryRecord): Line | undefined {
	const who = entry.kind === "pi.user" ? "owner" : entry.kind === "pi.assistant" ? "otto" : undefined;
	const message = entry.model?.[0];
	if (who === undefined || message === undefined) return undefined;
	return { id: String(entry.id), who, text: textOf(message.content) };
}

type Live = { run?: unknown; generation?: { message?: { content?: unknown } } };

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
			return {
				entries: self.derive([view], ([v]) => v.entries.flatMap((entry) => lineOf(entry) ?? [])),
				answering: self.derive([view], ([v]) => live(v).run !== undefined),
				answer: self.derive([view], ([v]) => textOf(live(v).generation?.message?.content)),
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
