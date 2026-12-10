// The factory bridge's link to Otto: small JSON messages over one WebSocket (ADR-0001).
//
// The bridge keeps every `say` it has not had an answer to, and sends it again after each `welcome`. Otto submits a
// say under its `sayId`, so a say sent again finds the same submission and gets the same answer. Otto keeps nothing
// about says itself: the bridge's journal is what outlives a drop.
import { compile, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";

export const PROTOCOL_VERSION = 1;

const Hello = obj({ type: lit("hello"), protocol: int() });
const Say = obj({ type: lit("say"), sayId: str({ minLength: 1, maxLength: 128 }), text: str({ minLength: 1 }) });

const Welcome = obj({ type: lit("welcome"), protocol: int() });
const Answer = obj({ type: lit("answer"), sayId: str(), text: str() });
/** The say ended without an answer, for good: `reason` is pi-durable's (`model_error`, `aborted`, ...). */
const Unanswered = obj({ type: lit("unanswered"), sayId: str(), reason: str(), detail: opt(str()) });
/** A message Otto could not take, such as another protocol version. */
const Refused = obj({ type: lit("refused"), reason: str() });

export const BridgeMessage = union([Hello, Say]);
export type BridgeMessage = Static<typeof BridgeMessage>;
export const OttoMessage = union([Welcome, Answer, Unanswered, Refused]);
export type OttoMessage = Static<typeof OttoMessage>;

const bridgeMessage = compile(BridgeMessage);
const ottoMessage = compile(OttoMessage);

function parse<T>(raw: string | ArrayBuffer, check: (value: unknown) => value is T): T | undefined {
	try {
		const value: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
		return check(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A message from the bridge, or undefined when it is not one. */
export const parseBridgeMessage = (raw: string | ArrayBuffer) => parse(raw, bridgeMessage.check);
/** A message from Otto, or undefined when it is not one. */
export const parseOttoMessage = (raw: string | ArrayBuffer) => parse(raw, ottoMessage.check);

export const encode = (message: BridgeMessage | OttoMessage): string => JSON.stringify(message);
