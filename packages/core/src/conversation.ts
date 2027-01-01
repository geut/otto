// The Chord contract for Otto's Conversation: the object serves it, the factory bridge holds it (and re-exposes it to
// the TUI). Chord only, so a client imports it without the Harness.
import {
	arr,
	bool,
	bytes,
	evolve,
	hostKind,
	int,
	lit,
	method,
	obj,
	oneOf,
	opt,
	remote,
	type Static,
	str,
	union,
} from "@earendil-works/chord";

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

/**
 * The calls the open gated Needs you items would let through, oldest first: the Needs you's ID, the tool, and the whole
 * of its arguments as JSON, which the decision's text cuts when they are long. A Needs you that lets no call through
 * (`ask_owner`'s) has none here. Added in version 4 of the Conversation.
 */
export const gatedCallsState = arr(obj({ needsYou: str(), tool: str(), args: str() }));
export type OpenGatedCall = { needsYou: string; tool: string; args: string };

/**
 * When each open Needs you was asked (epoch milliseconds, Otto's clock), oldest first, by its ID: beside `needsYou`, whose
 * items keep the shape earlier versions bind. Added in version 4 of the Conversation.
 */
export const needsYouAskedState = arr(obj({ needsYou: str(), at: int({ min: 0 }) }));
export type NeedsYouAsked = { needsYou: string; at: number };

/** One answer to one Needs you: an option's number (1-based) or the owner's own words, as after `/answer <id>`. */
export const AnswerRequest = obj({
	needsYou: str({ min: 1 }),
	answer: str(),
	/** The client's own ID for this answer: the same one again, for the same Needs you, gets the first outcome. */
	requestId: str({ min: 1 }),
});
export type AnswerRequest = Static<typeof AnswerRequest>;

const answerOutcomesV4 = [
	obj({ result: lit("answered"), option: opt(int()), text: str() }),
	obj({ result: lit("already_answered") }),
	obj({ result: lit("not_found") }),
	obj({ result: lit("invalid") }),
] as const;

/** What an answer came to in version 4 of the Conversation, which has no `dismissed`. */
const AnswerOutcomeV4 = union(answerOutcomesV4);

/**
 * What an answer came to: recorded (with the option's number when it picked one, and its text or the owner's words), or
 * why it changed nothing. `invalid` is an empty answer or an option number out of range: the item is still open.
 * `dismissed`, added in version 6, is an item the owner had dismissed.
 */
export const AnswerOutcome = union([...answerOutcomesV4, obj({ result: lit("dismissed") })]);
export type AnswerOutcome = Static<typeof AnswerOutcome>;

/** An outcome as a version 4 or 5 client gets it: a dismissed item is closed to it, like one answered before. */
export const answerOutcomeV4 = (outcome: AnswerOutcome): Static<typeof AnswerOutcomeV4> =>
	outcome.result === "dismissed" ? { result: "already_answered" } : outcome;

/** The Needs you items to dismiss, by ID: exactly these, never "all that are open". */
export const DismissRequest = obj({
	needsYou: arr(str({ min: 1 }), { min: 1 }),
	/** The client's own ID for this dismissal: the same one again, for the same items, gets the first results. */
	requestId: str({ min: 1 }),
});
export type DismissRequest = Static<typeof DismissRequest>;

/**
 * What dismissing one Needs you came to: closed without an answer, or why it changed nothing. `answer` is the one
 * recorded before, for an item `already_answered`.
 */
export const Dismissal = obj({
	needsYou: str(),
	result: oneOf("dismissed", "already_dismissed", "already_answered", "not_found"),
	answer: opt(obj({ option: opt(int()), text: str() })),
});
export type Dismissal = Static<typeof Dismissal>;

/** Where one Needs you stands. `answered` and `dismissed` are final. `answer` is the one recorded, for `answered`. */
export const NeedsYouStatus = obj({
	needsYou: str(),
	status: oneOf("open", "answered", "dismissed", "not_found"),
	answer: opt(obj({ option: opt(int()), text: str() })),
});
export type NeedsYouStatus = Static<typeof NeedsYouStatus>;

/** The types of image Otto takes, and keeps. */
const ImageType = oneOf("image/png", "image/jpeg");
export type ImageType = Static<typeof ImageType>;

/**
 * The image each of the owner's lines carries, oldest first, for the lines in `entries` that carry one: the line's ID,
 * and the image as Otto keeps it (its type, size in pixels and bytes), with `shrunk` when that is less than was sent. The
 * line's text is the owner's note, empty without one. `requestId` is the one its `sayImage` was made with, so a client
 * knows its own image's line from another's. `readImage` gets the image itself. Added in version 5 of the
 * Conversation.
 */
export const imagesState = arr(
	obj({
		line: str(),
		requestId: str({ min: 1 }),
		type: ImageType,
		width: int({ min: 1 }),
		height: int({ min: 1 }),
		bytes: int({ min: 1 }),
		shrunk: bool(),
	}),
);
export type LineImage = Static<typeof imagesState>[number];

/** One image said to Otto, with the owner's note when they wrote one. */
export const ImageRequest = obj({
	image: bytes(),
	/** The type the client takes the image for. Otto goes by the bytes. */
	type: str(),
	note: opt(str()),
	/** The client's own ID for this message: the same one again gets the first outcome, and says nothing new. */
	requestId: str({ min: 1 }),
});
export type ImageRequest = Static<typeof ImageRequest>;

/**
 * What saying an image came to: `said` once Otto took it (its line shows in `entries` and `images` when the Harness
 * places it, as with `say`), or why it didn't, with a `message` for the owner that says what to do. A refused image is
 * kept nowhere, and the model isn't asked. `too_large` is for its bytes or for the memory it takes to open. Sending it
 * again after a refusal takes a new `requestId`.
 */
export const ImageOutcome = union([
	obj({ result: lit("said") }),
	obj({ result: lit("unsupported_type"), message: str() }),
	obj({ result: lit("too_large"), message: str() }),
	obj({ result: lit("unreadable"), message: str() }),
	obj({ result: lit("model_cannot_see"), model: str(), message: str() }),
]);
export type ImageOutcome = Static<typeof ImageOutcome>;

/**
 * The Conversation's lines in versions 5 and 6: `image` marks one that carries an image, which `images` describes.
 * Earlier versions get such a line as `withImageMarker` words it.
 */
const entriesStateV5 = arr(obj({ id: str(), who: oneOf("owner", "otto"), text: str(), image: opt(bool()) }));

/**
 * The Conversation's lines from version 7: also `at`, when each was recorded (epoch milliseconds, Otto's clock). A line
 * has none when no time was recorded with it, as for those Otto wrote itself before version 7: never a guess.
 */
export const entriesState = arr(
	obj({ id: str(), who: oneOf("owner", "otto"), text: str(), image: opt(bool()), at: opt(int({ min: 0 })) }),
);
export type ConversationLine = Static<typeof entriesState>[number];

/** A line for a version 5 or 6 client: without its time. */
export const withoutTime = ({ at: _, ...line }: ConversationLine): Static<typeof entriesStateV5>[number] => line;

/**
 * A line for a client that shows text only: one that carries an image starts with `[image]`, before its note. Only
 * words: a client that can show the image goes by `images`, never by this text, which an owner may type too. Its time is
 * left out as well.
 */
export function withImageMarker({ image, at: _, ...line }: ConversationLine): Static<typeof Line> {
	return image ? { ...line, text: line.text === "" ? "[image]" : `[image] ${line.text}` } : line;
}

/** The image a line carries, as Otto keeps it; `not_found` for a line that carries none. */
export const ImageRead = union([
	obj({ result: lit("image"), type: ImageType, image: bytes() }),
	obj({ result: lit("not_found") }),
]);
export type ImageRead = Static<typeof ImageRead>;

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

const ConversationV3 = evolve(ConversationV2, (e) => e.addState("runningTools", runningToolsState));

const ConversationV4 = evolve(ConversationV3, (e) =>
	e
		.addState("gatedCalls", gatedCallsState)
		.addState("needsYouAsked", needsYouAskedState)
		.addMethod("answerNeedsYou", AnswerRequest, AnswerOutcomeV4),
);

const ConversationV5 = evolve(ConversationV4, (e) =>
	e
		.state("entries", entriesStateV5)
		.addState("images", imagesState)
		.addMethod("sayImage", ImageRequest, ImageOutcome)
		.addMethod("readImage", obj({ line: str() }), ImageRead),
);

const ConversationV6 = evolve(ConversationV5, (e) =>
	e
		.result("answerNeedsYou", AnswerOutcome)
		.addMethod("dismissNeedsYou", DismissRequest, arr(Dismissal))
		.addMethod("needsYouStatus", obj({ needsYou: arr(str({ min: 1 })) }), arr(NeedsYouStatus)),
);

/**
 * Otto's Conversation with its owner, served by Otto's object. Version 2 adds `needsYou`, the open Needs you items,
 * version 3 `runningTools`, the tools Otto is running with their live output, and version 4 `gatedCalls`, the calls the
 * open Needs you items would let through, `needsYouAsked`, when each was asked, and `answerNeedsYou`. Version 5 adds
 * `images`, the images the owner's lines carry, `sayImage` and `readImage`, and marks those lines in `entries`. The object
 * still binds clients of the earlier versions (`accepts`): an added member needs no mapping, as they never see it, and
 * versions 1–4 get a line that carries an image with a marker in its text (`withImageMarker`). Version 6 adds
 * `dismissNeedsYou`, `needsYouStatus`, and the `dismissed` outcome of `answerNeedsYou`. Versions 4 and 5 get
 * `dismissed` as `already_answered`. Version 7 adds `at` to the lines in `entries`, when each was recorded, which
 * versions 1–6 get without it.
 *
 * `answerNeedsYou` answers one Needs you, as the owner's `/answer` line does (the line and Otto's reply show in
 * `entries`), and resolves to what it came to. A call whose result was lost is made again with the same `requestId`.
 *
 * `sayImage` says one image, with or without a note. It is never read as an owner command or as the answer to a Needs
 * you. A call whose result was lost is made again with the same `requestId`, also after Otto restarted.
 *
 * `dismissNeedsYou` closes the named items without an answer, as the owner's `/dismiss` line does, and resolves to what
 * each came to, each ID once, in the order named; it is made again in the same way. `needsYouStatus` says where each named
 * item stands, with the answer recorded for an answered one, in the order named, also when its lines are no longer in
 * `entries`.
 */
export const Conversation = evolve(ConversationV6, (e) => e.state("entries", entriesState));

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

/** What starts a live `/factory` reply, as its whole first line: when the view it shows was read. A stale one starts with a {@link SNAPSHOT_LABEL}. */
export const FACTORY_HEADING = /^The factory as of [^\n]*:$/;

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

/** What ends the ID of the line that holds Otto's own reply to an owner command, such as `/answer`: no model wrote it. */
export const COMMAND_REPLY_ID_SUFFIX = ":reply";

/** The owner's answer to a Needs you as Otto recorded it: the option's number when it picked one, and the text. */
export type RecordedAnswer = { readonly option?: number; readonly text: string };

/** Otto's reply once it recorded the owner's answer to the Needs you `id`. */
export const needsYouAnsweredText = (id: string, { option, text }: RecordedAnswer) =>
	`Answered Needs you ${id} ${
		option === undefined ? "in your own words" : `with option ${option}`
	}, ${quoted(text)}. Otto carries on with it.`;

const NEEDS_YOU_ANSWERED =
	/^Answered Needs you (\S+) (?:in your own words|with option (\d+)), ("(?:[^"\\\n]|\\.)*")\. Otto carries on with it\.$/;

/** The Needs you and the recorded answer that a `needsYouAnsweredText` says; undefined for any other text. */
export function readNeedsYouAnswered(
	text: string,
): { readonly id: string; readonly answer: RecordedAnswer } | undefined {
	const [, id, option, words] = NEEDS_YOU_ANSWERED.exec(text) ?? [];
	if (id === undefined || words === undefined) return undefined;
	try {
		const said = JSON.parse(words) as string;
		return { id, answer: option === undefined ? { text: said } : { option: Number(option), text: said } };
	} catch {
		return undefined;
	}
}
