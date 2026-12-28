// The Chord contract for Otto's name, as the owner set it with `/character name`: the object serves it beside the
// Conversation, and the phone and the bridge hold it to say who speaks. Chord only, so a client imports it without the
// Harness.
import { remote, str } from "@earendil-works/chord";
import { OttoHost } from "./conversation.ts";

/** Otto's name until the owner sets one, and what a client shows while it doesn't know the name. */
export const DEFAULT_NAME = "Otto";

/** What of Otto's Character its clients show. */
export const Character = remote("otto.character", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: {
		/** Otto's name: one line of the owner's text, to be shown as text only. */
		name: str(),
	},
});
