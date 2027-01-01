// Otto's models with its credentials (GitHub's, Notion's) taken out of what they say, before anything of it is kept. The Harness
// stores a reply while it streams (and keeps what it stored when the run is stopped), so the finished message alone
// isn't enough: a credential is held back from the first streamed part that could be one.
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Models,
} from "@earendil-works/pi-ai";
import type { GitHubReads } from "./github.ts";
import { mapStrings } from "./remote.ts";

type Scrubber = Pick<GitHubReads, "scrub" | "scrubPartial">;
type Part = AssistantMessage["content"][number];
type Clean = (text: string) => string;

/** How often at most a streamed reply is scrubbed and passed on: each time takes the whole of it. */
const PASS_ON_MS = 50;

/** Stands in for what was wrong with a tool call's arguments when their text held a credential. */
const WITHHELD = "They were not a valid JSON object. Their text is left out, as it held a credential.";

/** Stands in for a tool's name that held a credential. No tool has it, and a provider takes it back as a name. */
const WITHHELD_NAME = "redacted_tool";

/** What stands in for the ID of the tool call at each place in one reply, the same in all its pieces and its end. */
type CallIds = (contentIndex: number) => string;

function callIds(): CallIds {
	const ids = new Map<number, string>();
	return (contentIndex) => {
		const id = ids.get(contentIndex) ?? `redacted_${crypto.randomUUID()}`;
		ids.set(contentIndex, id);
		return id;
	};
}

/**
 * A copy of the part at `index` with `clean` applied to what the model wrote. What comes with a tool call besides its
 * arguments is replaced or left out whole when `cleanRest` finds a credential in it.
 */
function cleanPart(part: Part, index: number, ids: CallIds, clean: Clean, cleanRest: Clean = clean): Part {
	if (part.type === "text") return { ...part, text: clean(part.text) };
	if (part.type === "toolCall") {
		const { id, name, namespace, thoughtSignature, argumentsError, ...rest } = part;
		const holds = (text: string) => cleanRest(text) !== text;
		return {
			...rest,
			id: holds(id) ? ids(index) : id,
			name: holds(name) ? WITHHELD_NAME : name,
			arguments: mapStrings(part.arguments, clean) as typeof part.arguments,
			...(namespace !== undefined && !holds(namespace) ? { namespace } : {}),
			...(thoughtSignature !== undefined && !holds(thoughtSignature) ? { thoughtSignature } : {}),
			// It quotes the text the model sent, and cuts pieces out of it: with a credential in it, none of it is kept.
			...(argumentsError === undefined ? {} : { argumentsError: holds(argumentsError) ? WITHHELD : argumentsError }),
		};
	}
	const thinking = clean(part.thinking);
	if (thinking === part.thinking) return { ...part };
	// The signature is of the text as it was.
	const { thinkingSignature: _, ...unsigned } = part;
	return { ...unsigned, thinking };
}

/** The end of a part as an event, which has no text of its own to keep. */
function endOf(contentIndex: number, partial: AssistantMessage): AssistantMessageEvent | undefined {
	const part = partial.content[contentIndex];
	if (part === undefined) return undefined;
	if (part.type === "text") return { type: "text_end", contentIndex, content: part.text, partial };
	if (part.type === "thinking") return { type: "thinking_end", contentIndex, content: part.thinking, partial };
	return { type: "toolcall_end", contentIndex, toolCall: part, partial };
}

export function scrubbedModels(models: Models, scrubber: Scrubber): Models {
	const scrub = (text: string) => scrubber.scrub(text);
	const scrubPartial = (text: string) => scrubber.scrubPartial(text);

	/** A finished reply. One that was cut off, or its error, may end in part of a credential. */
	const cleanMessage = (message: AssistantMessage, ids = callIds()): AssistantMessage => {
		const { content, ...rest } = message;
		const clean = ["stop", "toolUse", "deferred"].includes(message.stopReason) ? scrub : scrubPartial;
		return {
			...(mapStrings(rest, clean) as typeof rest),
			// A tool call's name, or arguments that don't parse, may be cut off too, however the reply ended.
			content: content.map((part, i) => cleanPart(part, i, ids, clean, scrubPartial)),
		};
	};

	const cleanStream = (source: AssistantMessageEventStream): AssistantMessageEventStream => {
		const out = createAssistantMessageEventStream();
		let queued: Exclude<AssistantMessageEvent, { type: "done" | "error" }>[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		/** The JSON text of each tool call's arguments so far, which the Harness parses itself. */
		const json = new Map<number, string>();
		/** The parts that held a credential: their streamed pieces are dropped, and only the clean text is passed on. */
		const dirty = new Set<number>();
		const ids = callIds();

		const passOn = () => {
			const last = queued.at(-1);
			if (last === undefined) return;
			const { content, ...rest } = last.partial;
			let held = false;
			const cleaned = content.map((part, i) => {
				let changed = false;
				const watched = (clean: (text: string) => string) => (text: string) => {
					const done = clean(text);
					if (done !== text) changed = true;
					return done;
				};
				if (!dirty.has(i)) {
					cleanPart(part, i, ids, watched(scrub));
					watched(scrub)(json.get(i) ?? "");
					if (changed) dirty.add(i);
				}
				const safe = cleanPart(part, i, ids, watched(scrubPartial));
				watched(scrubPartial)(json.get(i) ?? "");
				if (changed && !dirty.has(i)) {
					// The start of what may be a credential: the next pieces tell. In a part that is over, none come.
					if (i === content.length - 1) held = true;
					else dirty.add(i);
				}
				return safe;
			});
			if (held) return;
			const partial = { ...(mapStrings(rest, scrubPartial) as typeof rest), content: cleaned };
			const events = queued;
			queued = [];
			for (const event of events) {
				if (event.type === "start" || !dirty.has(event.contentIndex)) {
					if (event.type === "text_end" || event.type === "thinking_end" || event.type === "toolcall_end") {
						out.push(endOf(event.contentIndex, partial) ?? { type: "start", partial });
					} else out.push({ ...event, partial });
				}
			}
			for (const i of dirty) {
				const end = endOf(i, partial);
				if (end !== undefined) out.push(end);
			}
		};
		const tick = () => {
			timer = undefined;
			if (queued.length === 0) return;
			passOn();
			timer = setTimeout(tick, PASS_ON_MS);
		};

		void (async () => {
			for await (const event of source) {
				if (event.type === "done" || event.type === "error") {
					clearTimeout(timer);
					out.push(
						event.type === "done"
							? { ...event, message: cleanMessage(event.message, ids) }
							: { ...event, error: cleanMessage(event.error, ids) },
					);
					return;
				}
				if (event.type === "toolcall_delta") {
					json.set(event.contentIndex, (json.get(event.contentIndex) ?? "") + event.delta);
				}
				queued.push(event);
				if (timer === undefined) tick();
			}
			// Ended with a result and no last event.
			clearTimeout(timer);
			out.end(cleanMessage(await source.result(), ids));
		})();
		return out;
	};

	const cleanReply = async (reply: Promise<AssistantMessage>): Promise<AssistantMessage> => {
		try {
			return cleanMessage(await reply);
		} catch (error) {
			if (error instanceof Error) error.message = scrubPartial(error.message);
			throw error;
		}
	};

	const own: Pick<
		Models,
		"stream" | "complete" | "streamSimple" | "completeSimple" | "streamDeferred" | "fetchDeferred"
	> = {
		stream: (...args) => cleanStream(models.stream(...args)),
		complete: (...args) => cleanReply(models.complete(...args)),
		streamSimple: (...args) => cleanStream(models.streamSimple(...args)),
		completeSimple: (...args) => cleanReply(models.completeSimple(...args)),
		streamDeferred: (...args) => cleanStream(models.streamDeferred(...args)),
		fetchDeferred: (...args) => cleanReply(models.fetchDeferred(...args)),
	};
	return new Proxy(models, {
		get: (target, key) => {
			if (Object.hasOwn(own, key)) return own[key as keyof typeof own];
			const value: unknown = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
