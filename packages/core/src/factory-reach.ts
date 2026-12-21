// The Chord contract for whether Otto reaches the factory, and how old its Snapshot is: the object serves it beside the
// Conversation, and the phone holds it to say "the factory can't be reached" with the Snapshot's age. Chord only, so a
// client imports it without the Harness.
import { bool, int, nul, remote, union } from "@earendil-works/chord";
import { OttoHost } from "./conversation.ts";

/** Whether Otto reaches the factory now, and when its Snapshot was taken. */
export const FactoryReach = remote("otto.factory_reach", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: {
		/**
		 * Whether the factory can be reached: a welcomed bridge is linked and it last said it reaches the factory. False
		 * with no bridge linked, and while a newly welcomed bridge hasn't said yet.
		 */
		reachable: bool(),
		/**
		 * When the newest part of Otto's Snapshot was taken (epoch milliseconds, Otto's clock), or null when there is no
		 * Snapshot yet. A client words its age itself: nothing on Otto's side ticks.
		 */
		snapshotAt: union([int({ min: 0 }), nul()]),
	},
});
