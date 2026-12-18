// The Chord contract for Otto's Conversation: the object serves it, the factory bridge holds it (and re-exposes it to
// the TUI). Chord only, so a client imports it without the Harness.
import { arr, bool, hostKind, method, obj, oneOf, opt, remote, str } from "@earendil-works/chord";

/** Who someone is to Otto's Chord host. */
export type OttoPrincipal = { readonly kind: "otto" } | { readonly kind: "owner" };

/** Otto's object: the host that serves its Conversation. */
export const OttoHost = hostKind("otto");

const Line = obj({ id: str(), who: oneOf("owner", "otto"), text: str() });

/** The Conversation's members and methods, also re-exposed by the factory bridge's view for its TUI. */
export const conversationState = {
	/** The newest lines of the Conversation (a window), oldest first: what the owner said and what Otto answered. */
	entries: arr(Line),
	/** Whether Otto is working on an answer. */
	answering: bool(),
	/** The answer Otto is writing now, as far as it got; empty when none is in progress. */
	answer: str(),
};

export const conversationMethods = {
	/**
	 * Say a line to Otto. Resolves when the Harness admits the line, not when it is in `entries`: a line said while Otto
	 * is answering is queued, and shows in `entries` once the Harness places it. With `waitForAnswer`, the call instead
	 * waits for this exact submission and rejects if it goes unanswered.
	 */
	say: method(obj({ text: str({ min: 1 }), waitForAnswer: opt(bool()) })),
};

/** Otto's Conversation with its owner, served by Otto's object. */
export const Conversation = remote("otto.conversation", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: conversationState,
	methods: conversationMethods,
});

/**
 * The Snapshot label that starts an Otto line answered (in part) from Otto's Snapshot, as its whole first line: what
 * isn't live and how old it is. A client keeps it in view with any of the line's text (`snapshotLabel` makes it).
 */
export const SNAPSHOT_LABEL = /^\[(?:Not live|Partly live): [^\n]*\]$/;

/**
 * The headline that starts Otto's post about a judgment event, as its whole first line: the ticket and what happened.
 * A Snapshot label, when the post has one, is its second line; a client keeps both in view with any of the post's text.
 */
export const JUDGMENT_HEADLINE = /^\[Ticket \S+ [^\n]*\]$/;
