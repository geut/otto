// The bridge app's API, version 1 (`@otto/factory-bridge/v1`): what its plugins and its terminal entry import. The
// server and the terminal bundle share these contracts, so both ends have the same fingerprints.
import { evolve, hostKind, num, obj, oneOf, remote, str } from "@earendil-works/chord";
import {
	conversationMethods,
	conversationState,
	needsYouState,
	type OttoPrincipal,
	runningToolsState,
} from "@otto/core/conversation";

export { defineFacet } from "@earendil-works/chord";
export { Conversation } from "@otto/core/conversation";

/** Who someone is to the bridge's host: Otto (its parent link), the owner (the TUI), or the bridge's own server. */
export type BridgePrincipal = OttoPrincipal | { readonly kind: "server" };

/** The bridge's own host: the app kit's server (`Server` of `@earendil-works/chord/app`, not imported in a bundle). */
export const BridgeServer = hostKind("server");

/**
 * Whether the bridge reaches Otto's object over its Chord link: `connecting` until its first dial got an answer either
 * way, `up` while the object's Conversation is live over the link, `down` while it is not (the bridge dials again).
 * `since` is when it became so, in milliseconds since the epoch.
 */
export const reachState = obj({ state: oneOf("connecting", "up", "down"), since: num() });
export type Reach = { readonly state: "connecting" | "up" | "down"; readonly since: number };

/**
 * Otto's Conversation as the bridge re-exposes it to its TUI. The TUI holds this, never the object's own
 * `Conversation`: a hold relayed through the bridge to the object is refused on the object's child link. The bridge
 * serves it from its own copy, so it is live while Otto can't be reached: `reach` says so, the Conversation's members
 * keep their last values, and `say` rejects at once. Version 2 adds `needsYou`, the open Needs you items, kept like the
 * entries (the last known while Otto can't be reached). Version 3 adds `runningTools`, the tools Otto is running with
 * their live output, kept the same way. Version 4 adds `name`, Otto's name as the owner set it: "Otto" while the bridge
 * hasn't heard one, also from an object that doesn't serve it.
 */
const OttoViewV2 = evolve(
	remote("otto.bridge.view", {
		version: 1,
		params: {},
		hostAddress: () => BridgeServer(),
		state: { ...conversationState, reach: reachState },
		methods: conversationMethods,
	}),
	(e) => e.addState("needsYou", needsYouState),
);
const OttoViewV3 = evolve(OttoViewV2, (e) => e.addState("runningTools", runningToolsState));
export const OttoView = evolve(OttoViewV3, (e) => e.addState("name", str()));
