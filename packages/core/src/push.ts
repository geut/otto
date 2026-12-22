// Otto's push notifications: the VAPID key pair it makes once and keeps, the owner's push subscriptions (one per
// endpoint), and a durable send task per subscription and message. Any caller pushes with `pushToOwner(tx, message)`
// inside its own commit: the push is a task, never a `fetch` in the commit, so it survives eviction, and the task sends
// it (RFC 8291 encryption, RFC 8292 VAPID) through the host's `fetch`. A 404 or 410 drops the subscription; a 429 or
// 5xx is tried again after a pi-durable sleep, a bounded number of times. See the ticket's adr.md (#16).
import {
	defineDoc,
	defineExtension,
	defineTask,
	type JsonObject,
	ROOT_CONVERSATION_ID,
	type Tx,
} from "@earendil-works/pi-durable";
import {
	encryptPayload,
	type SubscriptionKeys,
	toBase64Url,
	type VapidKeys,
	validKeys,
	vapidAuthorization,
} from "./webpush.ts";

/** A message to push: what the notification shows, the URL a tap opens, and a tag (one notification per tag). */
export type PushMessage = {
	readonly title: string;
	readonly body: string;
	/** The URL the notification opens, on Otto's own origin (a path such as `/?needs-you=1a2b3c4d`). */
	readonly url: string;
	/** Notifications with the same tag replace each other; also the push's `Topic`, so the push service keeps the newest. */
	readonly tag: string;
	/** `high` for something the owner decides (a Needs you); `normal` by default. */
	readonly urgency?: "normal" | "high";
};

/** What a push service gets in the encrypted payload: JSON, kept under about 3 KB. */
export type PushPayload = { title: string; body: string; url: string; tag: string };

/** The host's side of pushing: its `fetch`, and the VAPID contact. Without one, a push does nothing. */
export type PushPort = {
	readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
	/** The VAPID `sub`: a `mailto:` or `https:` URL. Read when a push is sent. */
	readonly subject: () => string | undefined;
	/** Accept `http:` endpoints on a loopback address too. For tests only: real push services are `https:`. */
	readonly allowLoopbackHttp?: boolean;
	/** How long one push request may take, by default {@link PUSH_TIMEOUT_MS}. */
	readonly timeoutMs?: number;
};

/** One kept subscription. */
export type PushSubscriptionRecord = { endpoint: string; keys: { p256dh: string; auth: string }; addedAt: number };

export type PushValue = {
	/** Otto's VAPID key pair, made once (see `ensureVapidKeys`); null before. */
	vapid: { publicKey: string; d: string } | null;
	/** The kept subscriptions, oldest first, one per endpoint. */
	subscriptions: PushSubscriptionRecord[];
};

/** Otto's VAPID key pair and the owner's push subscriptions. */
export const PushDoc = defineDoc<PushValue & JsonObject>({
	kind: "otto.push",
	version: 1,
	scope: "session",
	initial: () => ({ vapid: null, subscriptions: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/** How many subscriptions Otto keeps at most: past it, the oldest goes. */
export const MAX_SUBSCRIPTIONS = 10;
/** How many times a push is tried, at most, when the push service answers 429 or 5xx or can't be reached. */
export const MAX_PUSH_ATTEMPTS = 5;
/** The waits before each try again, in milliseconds. */
export const PUSH_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000] as const;
/** The longest a push service's `Retry-After` may hold a try back. */
const MAX_RETRY_AFTER_MS = 6 * 60 * 60_000;
/** How long the push service keeps a push for a device that is offline: one day. */
export const PUSH_TTL_SECONDS = 86_400;
export const PUSH_TIMEOUT_MS = 10_000;
/**
 * The most the payload's JSON may take, in UTF-8 bytes, so it stays under about 3 KB: push services take 4 KB, and one
 * `aes128gcm` record (`encryptPayload`) holds 3,993 bytes.
 */
export const MAX_PAYLOAD_BYTES = 3_000;
/** Bounds on the payload's text, in characters, before its bytes are bounded. */
export const TITLE_LIMIT = 120;
export const BODY_LIMIT = 1_000;
const TAG_LIMIT = 64;
/** The most a URL's JSON may take, in bytes: a longer one opens Otto's start page (`/`) instead. */
const URL_BYTES = 1_000;

/**
 * A short digest of the kept endpoints (FNV-1a, 32-bit, over them sorted): it changes when one is kept or dropped, and
 * says nothing of the endpoints. Synchronous, so a Chord `derive` computes it. "" when none is kept.
 */
export function membershipDigest(endpoints: readonly string[]): string {
	if (endpoints.length === 0) return "";
	let hash = 0x811c9dc5;
	for (const char of [...endpoints].sort().join("\n")) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${endpoints.length}:${hash.toString(16).padStart(8, "0")}`;
}

/** Why an endpoint is refused, or nothing when Otto may push to it. */
export function checkEndpoint(endpoint: string, allowLoopbackHttp: boolean): string | undefined {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return "isn't a URL";
	}
	if (url.username !== "" || url.password !== "") return "must hold no credentials";
	if (url.protocol === "https:") return undefined;
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
	if (url.protocol === "http:" && loopback && allowLoopbackHttp) return undefined;
	return "must be https://";
}

/** Thrown by `subscribe` for a subscription Otto won't keep. */
export class PushRefused extends Error {
	readonly code: "refused_endpoint" | "refused_keys";
	constructor(code: "refused_endpoint" | "refused_keys", message: string) {
		super(message);
		this.code = code;
	}
}

/**
 * Why Otto won't keep `subscription`, checked before its commit (the key check is WebCrypto's, which is async): a
 * non-`https:` endpoint (unless `allowLoopbackHttp`), or keys WebCrypto can't encrypt for. Throws `PushRefused`.
 */
export async function checkSubscription(
	subscription: { endpoint: string; keys: SubscriptionKeys },
	allowLoopbackHttp: boolean,
): Promise<void> {
	const refused = checkEndpoint(subscription.endpoint, allowLoopbackHttp);
	if (refused !== undefined) throw new PushRefused("refused_endpoint", `The subscription's endpoint ${refused}.`);
	if (!(await validKeys(subscription.keys))) {
		throw new PushRefused("refused_keys", "The subscription's keys aren't a P-256 public key and a 16-byte secret.");
	}
}

/**
 * Keep `subscription` in `tx`, checked first (see `checkSubscription`, which this runs too): one per endpoint (the same endpoint again takes the new keys), at most
 * {@link MAX_SUBSCRIPTIONS}. Throws `PushRefused` for a non-`https:` endpoint (unless the port allows loopback
 * `http:`) or keys that aren't a P-256 point and a 16-byte secret.
 */
export async function subscribe(
	tx: Tx,
	subscription: { endpoint: string; keys: SubscriptionKeys },
	options: { allowLoopbackHttp: boolean; now: number },
): Promise<void> {
	await checkSubscription(subscription, options.allowLoopbackHttp);
	const doc = (await tx.doc(PushDoc)) as PushValue;
	const keys = { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth };
	const known = doc.subscriptions.find((kept) => kept.endpoint === subscription.endpoint);
	if (known !== undefined) {
		known.keys = keys;
		return;
	}
	doc.subscriptions.push({ endpoint: subscription.endpoint, keys, addedAt: options.now });
	while (doc.subscriptions.length > MAX_SUBSCRIPTIONS) doc.subscriptions.shift();
}

/** Keep `candidate` as Otto's VAPID key pair in `tx` unless it has one already; the kept one. */
export async function keepVapidKeys(tx: Tx, candidate: VapidKeys): Promise<VapidKeys> {
	const doc = (await tx.doc(PushDoc)) as PushValue;
	doc.vapid ??= { publicKey: candidate.publicKey, d: candidate.d };
	// A copy: the draft is gone once the commit ends.
	return { publicKey: doc.vapid.publicKey, d: doc.vapid.d };
}

const clip = (text: string, limit: number) => {
	const chars = [...text];
	return chars.length <= limit ? text : `${chars.slice(0, Math.max(0, limit - 1)).join("")}…`;
};

/** How many UTF-8 bytes `value`'s JSON takes: what goes in the encrypted record. */
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * `payload` with `field` cut to the most characters that keep its JSON within {@link MAX_PAYLOAD_BYTES} (counting
 * multibyte and escaped characters as the bytes they take), or `payload` itself when it fits already.
 */
function fit(payload: PushPayload, field: "title" | "body"): PushPayload {
	if (jsonBytes(payload) <= MAX_PAYLOAD_BYTES) return payload;
	const chars = [...payload[field]];
	// The longest cut that fits, by bisection: an empty one may not, and then the other field is cut.
	let low = 0;
	let high = chars.length - 1;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (jsonBytes({ ...payload, [field]: clip(payload[field], mid) }) <= MAX_PAYLOAD_BYTES) low = mid;
		else high = mid - 1;
	}
	return { ...payload, [field]: low === 0 ? "" : clip(payload[field], low) };
}

/**
 * The payload of `message`: its text cut to its bounds, and its JSON to {@link MAX_PAYLOAD_BYTES}, so every push Otto
 * stores fits one record. The URL and tag are kept as they are (a URL too long opens `/`; a tag is cut to 64
 * characters); the body is cut first, then the title.
 */
export function pushPayload(message: PushMessage): PushPayload {
	const url = jsonBytes(message.url) <= URL_BYTES ? message.url : "/";
	const payload = {
		title: clip(message.title, TITLE_LIMIT),
		body: clip(message.body, BODY_LIMIT),
		url,
		tag: clip(message.tag, TAG_LIMIT),
	};
	return fit(fit(payload, "body"), "title");
}

type SendInput = { endpoint: string; payload: PushPayload; urgency: "normal" | "high" };
type SendState = { phase: "send"; attempt: number };
/** How a push ended, for one subscription. */
export type PushOutcome = {
	result: "sent" | "dropped" | "gave_up" | "refused" | "unsubscribed" | "unsendable" | "no_port";
	status?: number;
	attempts: number;
};

/**
 * Push `message` to every kept subscription, in `tx`: one send task per subscription, background work of the root
 * Conversation, so it outlives the commit, the run and the process. Nothing when no subscription is kept. It creates
 * tasks, so it comes after the commit's admission, if any. The host's wake-up must be armed (Otto's `push` does it; a
 * run's tool already runs with it armed).
 */
export async function pushToOwner(tx: Tx, message: PushMessage): Promise<number> {
	const doc = (await tx.doc(PushDoc)) as PushValue;
	const payload = pushPayload(message);
	for (const { endpoint } of doc.subscriptions) {
		await tx.createTask(
			PushSend,
			{ endpoint, payload, urgency: message.urgency ?? "normal" },
			{ ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
		);
	}
	return doc.subscriptions.length;
}

/** A `Topic` header (at most 32 base64url characters) for a tag: the tag itself when it fits, else its hash. */
async function topicOf(tag: string): Promise<string> {
	if (/^[A-Za-z0-9_-]{1,32}$/.test(tag)) return tag;
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tag)));
	return toBase64Url(hash).slice(0, 32);
}

/**
 * How long to wait before trying `attempt` (2 for the first retry): the push service's `Retry-After` (seconds) when it
 * gives one, at most {@link MAX_RETRY_AFTER_MS}; else {@link PUSH_RETRY_DELAYS_MS}.
 */
function retryDelay(attempt: number, retryAfter: string | null): number {
	const seconds = retryAfter === null || retryAfter.trim() === "" ? Number.NaN : Number(retryAfter);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
	return PUSH_RETRY_DELAYS_MS[Math.min(attempt - 2, PUSH_RETRY_DELAYS_MS.length - 1)] ?? 60_000;
}

/**
 * The send task, sending through `port`: one push to one subscription. A phase sends once (a restart before it commits
 * sends again: a push is delivered at least once), then completes, drops the subscription (404, 410), or sleeps before trying again (429,
 * 5xx, no answer) until {@link MAX_PUSH_ATTEMPTS}.
 */
export const pushSendTask = (port: PushPort | undefined) =>
	defineTask<SendInput, SendState, PushOutcome>({
		name: "otto.push-send",
		version: 1,
		initial: () => ({ phase: "send", attempt: 1 }),
		phases: {
			send: async (task, runtime, context) => {
				const { endpoint, payload, urgency } = task.input;
				const attempt = task.state.checkpoint.attempt;
				const done = (outcome: Omit<PushOutcome, "attempts">) =>
					runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: { ...outcome, attempts: attempt } } }),
						context,
					);
				if (port === undefined) return done({ result: "no_port" });
				const doc = await runtime.snapshot(PushDoc, context);
				const subscription = doc?.subscriptions.find((kept) => kept.endpoint === endpoint);
				if (doc?.vapid == null || subscription === undefined) return done({ result: "unsubscribed" });
				if (checkEndpoint(endpoint, port.allowLoopbackHttp === true) !== undefined) return done({ result: "refused" });
				let body: Uint8Array<ArrayBuffer>;
				let authorization: string;
				try {
					body = await encryptPayload(new TextEncoder().encode(JSON.stringify(payload)), subscription.keys);
					authorization = await vapidAuthorization(doc.vapid, endpoint, port.subject(), Date.now());
				} catch {
					// Not the push service's doing: the same payload and keys would fail the same way again, so no retry.
					return done({ result: "unsendable" });
				}
				let status: number | undefined;
				let retryAfter: string | null = null;
				const controller = new AbortController();
				const disarm = runtime.setTimer(() => controller.abort(), port.timeoutMs ?? PUSH_TIMEOUT_MS);
				// A closing Harness ends the invocation: the request is dropped, and the next start sends it again.
				const stop = () => controller.abort();
				runtime.signal.addEventListener("abort", stop);
				try {
					const response = await port.fetch(endpoint, {
						method: "POST",
						headers: {
							Authorization: authorization,
							"Content-Encoding": "aes128gcm",
							"Content-Type": "application/octet-stream",
							TTL: String(PUSH_TTL_SECONDS),
							Urgency: urgency,
							Topic: await topicOf(payload.tag),
						},
						body,
						redirect: "manual",
						signal: controller.signal,
					});
					status = response.status;
					retryAfter = response.headers.get("retry-after");
					await response.body?.cancel().catch(() => {});
				} catch {
					status = undefined;
				} finally {
					disarm();
				}
				if (status !== undefined && status >= 200 && status < 300) return done({ result: "sent", status });
				if (status === 404 || status === 410) {
					// Gone: the push service says the browser unsubscribed. Dropped unless it subscribed again meanwhile.
					await runtime.commit(async (tx) => {
						const kept = (await tx.doc(PushDoc)) as PushValue;
						const at = kept.subscriptions.findIndex(
							(s) => s.endpoint === endpoint && s.keys.auth === subscription.keys.auth,
						);
						if (at >= 0) kept.subscriptions.splice(at, 1);
						return {
							status: "terminal",
							outcome: { status: "completed", result: { result: "dropped", status, attempts: attempt } },
						};
					}, context);
					return;
				}
				const retryable = status === undefined || status === 429 || status >= 500;
				if (!retryable || attempt >= MAX_PUSH_ATTEMPTS) {
					return done({ result: retryable ? "gave_up" : "refused", ...(status === undefined ? {} : { status }) });
				}
				const next = attempt + 1;
				await runtime.sleepUntil(
					runtime.now() + retryDelay(next, retryAfter),
					{ phase: "send", attempt: next },
					context,
				);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});

/** The send task as `pushToOwner` creates it: the Harness runs the one its registry holds, by name. */
const PushSend = pushSendTask(undefined);

/** The push extension: the send task, sending through `port` (none: every push does nothing). */
export const pushExtension = (port: PushPort | undefined) =>
	defineExtension({ name: "push", tasks: [pushSendTask(port)] });
