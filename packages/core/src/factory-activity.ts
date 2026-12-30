// The Chord contract for Factory activity: Otto's kept Factory view as structured groups, with what decides whether it
// is live. The object serves it beside the Conversation, and the phone's panel holds it. Chord only, so a client imports
// it without the Harness.
import { arr, bool, int, nul, obj, oneOf, opt, remote, type Static, str, union } from "@earendil-works/chord";
import { OttoHost } from "./conversation.ts";

/**
 * An open ticket. Its texts are the factory's, untrusted: data to show as text, never as markdown. `title`, `stage`,
 * `status` and `progress` are null for a ticket Otto knows only from a decision whose details it no longer keeps.
 */
const ticketFields = {
	key: str(),
	/** The ticket as the owner knows it: its `owner/repo#n` ref, else its key. */
	ref: str(),
	title: union([str(), nul()]),
	stage: union([str(), nul()]),
	status: union([str(), nul()]),
	statusReason: union([str(), nul()]),
	/** What is worked on now: the running agent's task, else the ticket's progress step; null when not known, or when it may be a path. */
	task: union([str(), nul()]),
	progress: union([obj({ done: int(), total: int() }), nul()]),
	/** `https:` URLs. */
	issue: opt(str()),
	pullRequest: opt(str()),
	/** Whether a judgment event newer than the view put it here: it isn't as of the view's `at`, but later. */
	sinceView: bool(),
};
export const ActivityTicket = obj(ticketFields);
export type ActivityTicket = Static<typeof ActivityTicket>;

/** A ticket that waits on the owner's decision, in the factory. It is not a Needs you, which Otto itself asks. */
export const ActivityDecision = obj({
	...ticketFields,
	decision: obj({
		/** What it waits for; `unknown` when the ticket's details weren't read, so Otto can't say. */
		kind: oneOf("question", "failure", "limit", "handoff", "unknown"),
		/**
		 * Which decision it is, when the factory asks for it: another one has another, though it asks the same in the same
		 * words. Null for one told by the ticket's status alone, which has no identity that outlasts an update, and when unknown.
		 */
		id: union([str(), nul()]),
		/** The question asked (the factory's text, untrusted), if one is and Otto has it. */
		question: union([str(), nul()]),
		/**
		 * Otto's headline for it. When `reported`, the one Otto's line in the Conversation starts with; in an update of
		 * several changes it starts a later paragraph, with `](` written `] (`. Null when Otto
		 * can't say what it waits for, or has no line that told of it.
		 */
		headline: union([str(), nul()]),
		/** Whether Otto told the owner of it in the Conversation. */
		reported: bool(),
		/**
		 * The ID of Otto's line that told of this very decision, in the Conversation's `entries`; null while none there did,
		 * though an earlier decision's line may have the same headline. A line it names may have left a client's `entries`.
		 */
		line: union([str(), nul()]),
	}),
});
export type ActivityDecision = Static<typeof ActivityDecision>;

/** Otto's kept Factory view, grouped as `/factory` groups it; each open ticket is in one group. */
const ActivityView = obj({
	/** When the bridge read it, and when it came to Otto (epoch milliseconds, Otto's clock). */
	at: int({ min: 0 }),
	receivedAt: int({ min: 0 }),
	/** How often the bridge reads one at least, if it said. */
	everyMs: opt(int({ min: 1 })),
	decisions: arr(ActivityDecision),
	running: arr(ActivityTicket),
	queued: arr(ActivityTicket),
	paused: arr(ActivityTicket),
	readyForHandoff: arr(ActivityTicket),
	other: arr(ActivityTicket),
});

/**
 * `view` is null when Otto has no view: not the same as one with no tickets. Pass the whole to `livenessOf`
 * (`./factory-liveness.ts`) with the client's clock to tell live, last known and no data: nothing on Otto's side ticks.
 */
export const Activity = obj({
	/** Whether a bridge is linked, and since when it reaches the factory without a break (absent while it doesn't). */
	link: obj({ linked: bool(), since: opt(int({ min: 0 })) }),
	/** Whether the bridge's last try to read a view failed. */
	viewFailed: bool(),
	view: union([ActivityView, nul()]),
});
export type Activity = Static<typeof Activity>;

/** Otto's Factory activity, live. One member, so a holder never sees a new view with an old link, or the reverse. */
export const FactoryActivity = remote("otto.factory_activity", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: { activity: Activity },
});
