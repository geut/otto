// The Chord contract for Otto's Conversation: the object serves it, the factory bridge holds it (and re-exposes it to
// the TUI). Chord only, so a client imports it without the Harness.
import { arr, bool, evolve, hostKind, lit, method, obj, oneOf, opt, remote, str, union } from "@earendil-works/chord";

/**
 * Who someone is to Otto's Chord host: Otto itself, the owner (their Access login), or the factory bridge's service
 * token (`otto tui`), which holds the Conversation but may not change where the owner's notifications go.
 */
export type OttoPrincipal = { readonly kind: "otto" } | { readonly kind: "owner" } | { readonly kind: "bridge" };

/** Otto's object: the host that serves its Conversation. */
export const OttoHost = hostKind("otto");

const Line = obj({ id: str(), who: oneOf("owner", "otto"), text: str() });

/** One open Needs you: what Otto asks the owner to decide, the numbered options (1-based), and Otto's reasoning. */
const NeedsYouItem = obj({ id: str(), decision: str(), options: arr(str()), reasoning: str() });
export type NeedsYouOpen = { id: string; decision: string; options: string[]; reasoning: string };

/** The Conversation's members and methods (version 1), also re-exposed by the factory bridge's view for its TUI. */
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

/** The open Needs you items, oldest first: added in version 2 of the Conversation and of the bridge's view. */
export const needsYouState = arr(NeedsYouItem);

/**
 * The tool calls Otto is running now, in call order, each with the output it has written so far (the retained part,
 * when it is long); empty when none runs. Added in version 3 of the Conversation and of the bridge's view.
 */
export const runningToolsState = arr(obj({ name: str(), output: str() }));
export type RunningTool = { name: string; output: string };

const ConversationV1 = remote("otto.conversation", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: conversationState,
	methods: {
		...conversationMethods,
		/**
		 * Say a line to Otto and resolve to how this exact submission ended: Otto's settled answer to it, labelled as the
		 * Conversation shows it, or why it went unanswered. For a client that prints one answer (`otto say` with no link
		 * running): a turn's words before a tool call are not the answer.
		 */
		ask: method(
			obj({ text: str({ min: 1 }) }),
			union([
				obj({ kind: lit("answer"), text: str() }),
				obj({ kind: lit("unanswered"), reason: str(), detail: opt(str()) }),
			]),
		),
	},
});

const ConversationV2 = evolve(ConversationV1, (e) => e.addState("needsYou", needsYouState));

/**
 * Otto's Conversation with its owner, served by Otto's object. Version 2 adds `needsYou`, the open Needs you items, and
 * version 3 `runningTools`, the tools Otto is running with their live output. An added member needs no mapping: the
 * object still binds clients of the earlier versions (`accepts`), which never see it.
 */
export const Conversation = evolve(ConversationV2, (e) => e.addState("runningTools", runningToolsState));

/**
 * `text` as literal characters: line breaks stay, a tab becomes spaces, and every other control character (C0, DEL, C1:
 * escape sequences included) is shown in caret notation (`^[`) or as `�`, so text said to or by Otto, or written by a
 * tool, can never move a terminal's cursor, erase or restyle what is drawn.
 */
export function literal(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
	return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (char) => {
		const code = char.charCodeAt(0);
		if (char === "\t") return "    ";
		if (code < 0x20) return `^${String.fromCharCode(code + 64)}`;
		if (code === 0x7f) return "^?";
		return "\ufffd";
	});
}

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

/**
 * The headline that starts Otto's line for a Needs you, as its whole first line: its ID and the decision (quoted).
 * `needsYouText` makes the whole line.
 */
export const NEEDS_YOU_HEADLINE = /^\[Needs you (\S+): [^\n]*\]$/;

/** The query parameter of the app's URL that names a Needs you to open at: `/?needs-you=<id>`. */
export const NEEDS_YOU_PARAM = "needs-you";

/** The app's URL that opens at the Needs you `id`: what its notification's tap opens. */
export const needsYouUrl = (id: string) => `/?${NEEDS_YOU_PARAM}=${encodeURIComponent(id)}`;

/** Model text, quoted on one line: a reader sees where it starts and ends, whatever it says. */
const quoted = (text: string) => JSON.stringify(text);

/**
 * Otto's line for a Needs you: the headline with the decision, the numbered options, Otto's reasoning, and how to
 * answer. The decision, options and reasoning are the model's words, quoted as data.
 */
export function needsYouText(item: NeedsYouOpen): string {
	return [
		`[Needs you ${item.id}: ${quoted(item.decision)}]`,
		...item.options.map((option, i) => `${i + 1}. ${quoted(option)}`),
		`Otto's reasoning: ${quoted(item.reasoning)}`,
		`Answer with /answer ${item.id} <option number or your own words>.`,
	].join("\n");
}
