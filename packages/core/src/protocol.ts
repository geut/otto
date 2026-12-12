// The factory bridge's link to Otto: small JSON messages over one WebSocket (ADR-0001).
//
// The bridge keeps every `say` it has not had an answer to, and sends it again after each `welcome`. Otto submits a
// say under its `sayId`, so a say sent again finds the same submission and gets the same answer. Otto keeps nothing
// about says itself: the bridge's journal is what outlives a drop.
import { compile, int, lit, obj, opt, type Static, str, union, unsafe } from "@earendil-works/pi-schema";

export const PROTOCOL_VERSION = 1;

/** The ID the bridge gives a say. Made only by {@link toSayId}, {@link newSayId} or a checked message. */
export type SayId = string & { readonly __brand: "SayId" };
/** A say ID on the wire. The compiled check verifies the string; the brand is the type it earns. */
export const SayId = unsafe<SayId>(str({ minLength: 1, maxLength: 128 }));
const sayId = compile(SayId);

export const isSayId = (value: unknown): value is SayId => sayId.check(value);

/** `value` as a say ID, or an error when it can't be one. */
export function toSayId(value: string): SayId {
	if (!isSayId(value)) throw new Error(`A say ID is 1 to 128 characters; got ${JSON.stringify(value)}`);
	return value;
}

export const newSayId = (): SayId => toSayId(crypto.randomUUID());

/** How one line said to Otto ended. `reason` is pi-durable's (`model_error`, `aborted`, ...). */
export const SayOutcome = union([
	obj({ kind: lit("answer"), text: str() }),
	obj({ kind: lit("unanswered"), reason: str(), detail: opt(str()) }),
]);
export type SayOutcome = Static<typeof SayOutcome>;

const Hello = obj({ type: lit("hello"), protocol: int() });
const Say = obj({ type: lit("say"), sayId: SayId, text: str({ minLength: 1 }) });

const Welcome = obj({ type: lit("welcome"), protocol: int() });
const Answer = obj({ type: lit("answer"), sayId: SayId, text: str() });
/** The say ended without an answer, for good. */
const Unanswered = obj({ type: lit("unanswered"), sayId: SayId, reason: str(), detail: opt(str()) });
/** A message Otto could not take, such as another protocol version. */
const Refused = obj({ type: lit("refused"), reason: str() });

export const BridgeMessage = union([Hello, Say]);
export type BridgeMessage = Static<typeof BridgeMessage>;
export const OttoMessage = union([Welcome, Answer, Unanswered, Refused]);
export type OttoMessage = Static<typeof OttoMessage>;

const bridgeMessage = compile(BridgeMessage);
const ottoMessage = compile(OttoMessage);

/** Parse JSON text and check it: the value, or undefined when it is not JSON or fails `check`. */
export function parseJson<T>(raw: string | ArrayBuffer, check: (value: unknown) => value is T): T | undefined {
	try {
		const value: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
		return check(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A message from the bridge, or undefined when it is not one. */
export const parseBridgeMessage = (raw: string | ArrayBuffer) => parseJson(raw, bridgeMessage.check);
/** A message from Otto, or undefined when it is not one. */
export const parseOttoMessage = (raw: string | ArrayBuffer) => parseJson(raw, ottoMessage.check);

export const encode = (message: BridgeMessage | OttoMessage): string => JSON.stringify(message);

/** The outcome as Otto's message for it. */
export function outcomeMessage({ sayId, outcome }: { sayId: SayId; outcome: SayOutcome }): OttoMessage {
	switch (outcome.kind) {
		case "answer":
			return { type: "answer", sayId, text: outcome.text };
		case "unanswered":
			return { type: "unanswered", sayId, reason: outcome.reason, ...detailOf(outcome) };
		default: {
			const _exhaustive: never = outcome;
			return _exhaustive;
		}
	}
}

/** Otto's answer or unanswered message as the outcome it reports. */
export function messageOutcome(message: Extract<OttoMessage, { sayId: SayId }>): SayOutcome {
	switch (message.type) {
		case "answer":
			return { kind: "answer", text: message.text };
		case "unanswered":
			return { kind: "unanswered", reason: message.reason, ...detailOf(message) };
		default: {
			const _exhaustive: never = message;
			return _exhaustive;
		}
	}
}

const detailOf = ({ detail }: { detail?: string }) => (detail === undefined ? {} : { detail });
