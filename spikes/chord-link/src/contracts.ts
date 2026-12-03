// PROTOTYPE, throwaway. The Chord contracts every end of the spike shares: the Durable Object (worker.ts), the bridge
// (bridge/), the bridge's TUI bundle and the runner's scripted clients. Same code on every end, so the same fingerprints.

import { arr, bool, hostKind, int, method, obj, remote, str } from "@earendil-works/chord";

/** Who someone is, on every host of the spike. */
export type P =
	| { readonly kind: "otto" }
	| { readonly kind: "server" }
	| { readonly kind: "bridge"; readonly factory: string }
	| { readonly kind: "owner"; readonly via: string };

/** The Durable Object's host: Otto. */
export const Otto = hostKind("otto");

/** The bridge's host. The Chord app kit's server is `hostKind("server")` (chord dist/node/app/app.js:39). */
export const BridgeServer = hostKind("server");

const Entry = obj({ id: str(), kind: str(), text: str() });

const members = {
	/** The Durable Object instance serving this object: it changes when the object was evicted and built again. */
	servedBy: str(),
	/** A window over pi-durable's root Conversation, each entry as text. */
	entries: arr(Entry),
	/** Whether a run is going (pi-durable's `pi.live` document). */
	running: bool(),
};

const methods = {
	/** Submits an input to the root Conversation (the faux model answers); returns the submission's id. */
	say: method(obj({ text: str() }), str()),
	/** Waits `ms`, then answers: a call that is in flight when the link drops. */
	slow: method(obj({ ms: int(), label: str() }), str()),
};

/** Otto's Conversation, served by the Durable Object. */
export const Conversation = remote("otto.conversation", {
	version: 1,
	params: {},
	hostAddress: () => Otto(),
	state: members,
	methods,
});

/**
 * The bridge's view of Otto's Conversation, served by the bridge and re-exposing the Durable Object's members: what a
 * TUI on the laptop holds (a client of the bridge cannot hold `Conversation` through it, see README step 6).
 */
export const OttoView = remote("otto.bridge.view", {
	version: 1,
	params: {},
	hostAddress: () => BridgeServer(),
	state: { factory: str(), ...members },
	methods,
});
