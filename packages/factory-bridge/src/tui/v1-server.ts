// The bridge app's server-only API, version 1 (`@otto/factory-bridge/v1/server`): what its server plugin reads of Otto.
// Each `otto tui` server passes its own instance of this module to its plugins (`serve.ts`), so the plugin reads
// that server's link to Otto; nothing imports this file at run time.
import type { FollowAttach } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { NeedsYouOpen, RunningTool } from "@otto/core/conversation";
import type { Reach } from "./v1.ts";

export type ViewLine = { id: string; who: "owner" | "otto"; text: string };

/** What the bridge shows the TUI: its last copy of Otto's Conversation, and whether it reaches Otto now. */
export type ViewState = {
	entries: ViewLine[];
	answering: boolean;
	answer: string;
	/** The open Needs you items, oldest first. */
	needsYou: NeedsYouOpen[];
	/** The tools Otto is running, with their output so far. */
	runningTools: RunningTool[];
	reach: Reach;
	/** Otto's name; "Otto" while the bridge hasn't heard one. */
	name: string;
};

export type OttoSide = {
	/** The bridge's view, for `self.follow`: live whatever its link to Otto does. */
	readonly view: FollowAttach<ViewState>;
	/** Says a line to Otto; rejects at once while unreachable, or if the link drops before the call resolves. */
	say(text: string, waitForAnswer: boolean, context: Context): Promise<null>;
};

/** This server's side of Otto, given to its plugins. */
export declare const otto: OttoSide;
