// The Chord contract for push notifications: the object serves it beside the Conversation and `FactoryReach`, and the
// phone holds it to turn notifications on. Chord only, so a client imports it without the Harness.
import { bool, method, obj, remote, str } from "@earendil-works/chord";
import { OttoHost } from "./conversation.ts";

/** A subscription as the browser's `PushSubscription.toJSON()` gives it: its endpoint and keys (base64url). */
export const PushSubscriptionSchema = obj({
	endpoint: str({ min: 1, max: 2048 }),
	keys: obj({ p256dh: str({ min: 1, max: 256 }), auth: str({ min: 1, max: 256 }) }),
});

/** Otto's push notifications: the VAPID key a browser subscribes with, and whether any subscription is kept. */
export const Push = remote("otto.push", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: {
		/**
		 * Otto's VAPID public key: the uncompressed P-256 point, base64url, as `PushManager.subscribe`'s
		 * `applicationServerKey` takes it. Otto makes it once and keeps it, so it stays the same across restarts.
		 */
		publicKey: str(),
		/** Whether Otto keeps at least one push subscription. */
		subscribed: bool(),
		/**
		 * A digest of the kept subscriptions' endpoints: it changes whenever one is kept or dropped, even when `subscribed`
		 * doesn't, so a browser knows to ask `keeps` about its own again. Not the endpoints themselves.
		 */
		membership: str(),
	},
	methods: {
		/**
		 * Keep a push subscription, so Otto's pushes reach it. Its endpoint must be `https:`. The same endpoint again
		 * replaces its keys: one subscription per endpoint. Rejects with `refused_endpoint` or `refused_keys`.
		 */
		subscribe: method(PushSubscriptionSchema),
		/**
		 * Whether Otto keeps the subscription at `endpoint`: a browser asks for its own, so it knows Otto still pushes to
		 * it (Otto drops one its push service says is gone). The owner's only.
		 */
		keeps: method(obj({ endpoint: str({ min: 1, max: 2048 }) }), bool()),
		/** Push a short confirmation to every kept subscription. Resolves once the push is stored, not delivered. */
		test: method(),
	},
});
