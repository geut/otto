// `otto say` with no `otto link` running: one line said straight to Otto's Conversation over its Chord endpoint, as
// `otto tui` says it, and Otto's answer to it. Nothing waits in a journal: when Otto can't be reached, the say fails.
import { createHost, isChordError } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Conversation } from "@otto/core/conversation";
import type { Dialed } from "./tui/otto-link.ts";
import type { BridgePrincipal } from "./tui/v1.ts";

/** Otto couldn't be reached over Chord, or dropped the link before it answered. */
export class OttoUnreachable extends Error {}

/** Otto took the line but didn't answer it (a model error, say). */
export class OttoDidNotAnswer extends Error {
	readonly reason: string;
	readonly detail: string | undefined;

	constructor(reason: string, detail?: string) {
		super(`Otto didn't answer: ${reason}${detail ? `: ${detail}` : ""}`);
		this.reason = reason;
		this.detail = detail;
	}
}

export type ChordSayOptions = {
	readonly dial: () => Dialed;
	readonly text: string;
	/** How long to wait for Otto to take the link; default 15 s. */
	readonly linkWithinMs?: number;
};

/** Says `text` to Otto over a Chord link, and resolves to Otto's settled answer to it. */
export async function sayOverChord(options: ChordSayOptions): Promise<string> {
	const { linkWithinMs = 15_000 } = options;
	const host = createHost<BridgePrincipal>({ onError: () => {} });
	await host.load([], context);
	const dialed = options.dial();
	try {
		let dropped = false;
		void dialed.closed.then(() => {
			dropped = true;
		});
		host.connect(dialed.link, { principal: { kind: "otto" } }, context);
		const conversation = await Promise.race([
			host.get(Conversation, {}, context),
			dialed.closed.then(() => {
				throw new OttoUnreachable("Otto can't be reached");
			}),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new OttoUnreachable("Otto didn't take the link in time")), linkWithinMs).unref(),
			),
		]);
		try {
			// The settled outcome of this exact submission, from Otto: never a line inferred from the transcript, which
			// could be a turn's words before a tool call.
			let outcome: Awaited<ReturnType<typeof conversation.ask>>;
			try {
				outcome = await conversation.ask({ text: options.text }, context);
			} catch (error) {
				if (dropped || isChordError(error, "unavailable")) {
					throw new OttoUnreachable("the link to Otto dropped; answer not confirmed");
				}
				throw error;
			}
			if (outcome.kind === "unanswered") throw new OttoDidNotAnswer(outcome.reason, outcome.detail);
			return outcome.text;
		} finally {
			conversation.release();
		}
	} finally {
		dialed.close();
		await Promise.race([dialed.closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
		await host.close(context);
	}
}
