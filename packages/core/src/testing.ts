// A scripted model for tests: no key, no network.
import {
	createModels,
	createProvider,
	type JsonObject,
	type Models,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createFauxCore,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { IMAGE_FRAMING, imageSize } from "./image.ts";
import type { ModelRef } from "./model.ts";
import {
	type Bytes,
	contentKeys,
	ecdh,
	exportRaw,
	fromBase64Url,
	type SubscriptionKeys,
	toBase64Url,
} from "./webpush.ts";

export const ECHO_MODEL: ModelRef = { provider: "faux", modelId: "faux-1" };
/** `ECHO_MODEL`, without image input. */
export const BLIND_MODEL: ModelRef = { provider: "faux", modelId: "blind" };
/**
 * The scripted Second opinion. It agrees with a call, unless the call's arguments or Otto's reason hold a marker:
 * `[disagree]`, `[fail]` (a model error) or `[mumble]` (an answer with no verdict).
 */
export const SECOND_OPINION_MODEL: ModelRef = { provider: "faux", modelId: "second-opinion" };

export type EchoModelOptions = {
	/** Before answering (or calling a tool for) a line that starts with "slow", wait this long (to stop a run midway). */
	readonly slowMs?: number;
	/**
	 * A line starting with "fail" gets a model error instead of an answer (after `slowMs`, when it also starts with
	 * "fail slow"), so its run fails. With a pattern, a line that matches it does.
	 */
	readonly failLines?: boolean | RegExp;
	/** Counts the model's requests. */
	readonly calls?: { count: number };
	/** Every request the model gets, in order: its transcript, system messages (the prompt's sections) included. */
	readonly requests?: TranscriptContext[];
	/** Every request the scripted Second opinion gets, in order; `calls` and `requests` don't hold them. */
	readonly secondOpinions?: TranscriptContext[];
	/** What it says when it disagrees, or fails, instead of its usual words. */
	readonly opinionWords?: string;
	/** How long the scripted Second opinion takes, or a function of its prompt saying so; it answers at once by default. */
	readonly secondOpinionMs?: number | ((prompt: string) => number);
	/**
	 * Stream each answer to a line at about this many tokens (a token is 4 characters) per second; at once by default.
	 * An answer with a tool's result comes at once, however long the result, unless `paceResults`.
	 */
	readonly tokensPerSecond?: number;
	/** Stream answers with tools' results at `tokensPerSecond` too (keep them short). */
	readonly paceResults?: boolean;
	/** A line matching one of these makes the model call its tool, and then answer with the tool's result. */
	readonly toolCalls?: readonly ScriptedToolCall[];
	/**
	 * How the model answers with a tool's result. By default it repeats the whole result; a test gives its own wording
	 * (one that drops what the result said, say) to see what Otto adds whatever the model writes.
	 */
	readonly answerWith?: (result: ToolResultSeen) => string;
};

/** A tool's result, as the scripted model sees it. */
export type ToolResultSeen = { readonly tool: string; readonly text: string; readonly isError: boolean };

export type ScriptedToolCall = {
	readonly line: RegExp;
	readonly tool: string;
	/** The call's arguments, or a function making them from the line. */
	readonly args?: JsonObject | ((line: string) => JsonObject);
	/** Words the model writes in the same turn, before its calls ("I'll look that up."), as a real model may. */
	readonly preamble?: string;
	/** More calls the model makes in the same turn, for a reply that draws on several reads. */
	readonly also?: ReadonlyArray<Omit<ScriptedToolCall, "line" | "also" | "next">>;
	/**
	 * Calls the model makes next, one per turn, after each round of results (a walk through reads), before it answers
	 * with the last round's results. Arguments may be made from the line and the last round's results (an id read in
	 * them, say).
	 */
	readonly next?: ReadonlyArray<ScriptedNextCall>;
};

/** A call of a scripted walk (`ScriptedToolCall.next`). */
export type ScriptedNextCall = {
	readonly tool: string;
	readonly args?: JsonObject | ((line: string, results: readonly ToolResultSeen[]) => JsonObject);
};

type Part = { type: string; text?: string };
const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: ((content as Part[] | undefined) ?? []).map((part) => part.text ?? "").join("");

type SeenImage = { type: "image"; data: string; mimeType: string };

/** The image of a message, if it carries one. */
const imageIn = (content: unknown) =>
	Array.isArray(content) ? (content as Part[]).find((part): part is SeenImage => part.type === "image") : undefined;

/** What the scripted model says it sees: the image's type, size in pixels, and a marker only these bytes give. */
async function sightOf({ data, mimeType }: SeenImage): Promise<string> {
	const image = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
	const { width, height } = imageSize(image) ?? { width: 0, height: 0 };
	return `${mimeType} ${width}x${height} #${await imageMarker(image)}`;
}

/** The marker `echoModels` answers an image with: the start of the SHA-256 of its bytes, in hex. */
export async function imageMarker(image: Uint8Array): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(image)));
	return Array.from(hash.subarray(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The scripted Second opinion's answer to a call (see `SECOND_OPINION_MODEL`). */
function secondOpinion(context: TranscriptContext, words: string | undefined) {
	const asked = textOf(context.messages.findLast((message) => message.role === "user")?.content);
	// Not the line Otto answers, which may quote an earlier call.
	const call = asked
		.split("\n")
		.filter((line) => /^(?:Arguments|Otto's reason): /.test(line))
		.join("\n");
	if (call.includes("[fail]")) {
		return fauxAssistantMessage("", { stopReason: "error", errorMessage: words ?? "scripted failure" });
	}
	if (call.includes("[mumble]")) return fauxAssistantMessage("Hard to say.");
	return fauxAssistantMessage(
		JSON.stringify(
			call.includes("[disagree]")
				? { verdict: "disagree", reasoning: words ?? "That goes too far." }
				: { verdict: "agree", reasoning: "It does what was asked." },
		),
	);
}

/** `args`, with a `why` when `tool` requires one (a gated tool) and the script gives none, as a real model would. */
function withWhy(context: TranscriptContext, tool: string, args: JsonObject): JsonObject {
	const offered = context.messages
		.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
		.findLast(({ name }) => name === tool);
	const { required } = (offered?.parameters ?? {}) as { required?: readonly string[] };
	return required?.includes("why") && args.why === undefined ? { ...args, why: "The owner asked for it." } : args;
}

/** The first line of what the model is told about a judgment event: the ticket and the kind. */
const JUDGMENT = /^A judgment event from the factory on ticket (\S+): (\w+)\./;

/** What the model is told when the owner answers a Needs you: its ID, and the answer's line. */
const RESUME = /^The owner answered Needs you (\S+)\./;
const RESUME_ANSWER = /^The owner's answer(?:, in their own words)?: (.*)$/m;

/**
 * Answers each line with `heard "<line>" (line <n>)`, where n counts the owner's lines the model can see: a
 * Conversation that carries on shows a growing n.
 *
 * An image gets `saw <type> <width>x<height> #<marker>, with "<note>" (line <n>)`, or `with no note` (see `imageMarker`).
 * Its note is matched as a line's words are.
 *
 * A line matching one of `toolCalls` gets a call of its tool (and its `also` calls) instead, and the tools' results get
 * the answer `<tool> answered: <text>`, or `<tool> failed: <text>` for an error result, one line per result.
 *
 * A judgment event gets `Suggestion: look into <ticket> (<kind>) and answer it.`
 *
 * The owner's answer to a Needs you gets `Carrying on with Needs you <id>: <the answer's line>`, such as
 * `option 2, "Wait"` or `"Ask the team first"`.
 */
export function echoModels(options: EchoModelOptions = {}): Models {
	const respond: FauxResponseFactory = async (context: TranscriptContext, _options, _state, model) => {
		if (model.id === SECOND_OPINION_MODEL.modelId) {
			options.secondOpinions?.push(context);
			const { secondOpinionMs } = options;
			const ms =
				typeof secondOpinionMs === "function"
					? secondOpinionMs(textOf(context.messages.findLast((message) => message.role === "user")?.content))
					: secondOpinionMs;
			if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
			return secondOpinion(context, options.opinionWords);
		}
		if (options.calls) options.calls.count += 1;
		options.requests?.push(context);
		// A compaction's summary request (a long Conversation): a short summary, not an echo of the whole transcript,
		// which would quote the last summary in each next one and grow without end.
		const first = context.messages[0];
		if (first?.role === "system" && textOf(first.content).startsWith("You are a context summarization assistant")) {
			return fauxAssistantMessage("## Goal\n- Talk with the owner.");
		}
		const lines = context.messages.filter((message) => message.role === "user");
		const said = lines.at(-1)?.content;
		const image = imageIn(said);
		// Without Otto's own words beside an image.
		const text = textOf(
			Array.isArray(said) ? said.filter((part) => !("text" in part && part.text.startsWith(IMAGE_FRAMING))) : said,
		);
		// The turn's tool results, oldest first: the model answers with them.
		const results: ToolResultSeen[] = [];
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const message = context.messages[i];
			// A changed prompt section (Memory after a write, say) comes as a system message after the results.
			if (message?.role === "system" && results.length === 0) continue;
			if (message?.role !== "toolResult") break;
			results.unshift({ tool: message.toolName, text: textOf(message.content), isError: message.isError });
		}
		if (results.length > 0) {
			// A scripted walk: the next call of the line's `next`, by how many rounds of calls this line has had.
			const walk = options.toolCalls?.find(({ line }) => line.test(text))?.next;
			if (walk !== undefined) {
				const start = context.messages.findLastIndex((message) => message.role === "user");
				const rounds = context.messages.slice(start + 1).filter((message) => message.role === "assistant").length;
				const next = walk[rounds - 1];
				if (next !== undefined) {
					const args = typeof next.args === "function" ? next.args(text, results) : (next.args ?? {});
					return fauxAssistantMessage([fauxToolCall(next.tool, withWhy(context, next.tool, args))], {
						stopReason: "toolUse",
					});
				}
			}
			const answer = (result: ToolResultSeen) =>
				options.answerWith?.(result) ?? `${result.tool} ${result.isError ? "failed" : "answered"}: ${result.text}`;
			return fauxAssistantMessage(results.map(answer).join("\n"));
		}
		if (text.startsWith("slow") && options.slowMs) await new Promise((resolve) => setTimeout(resolve, options.slowMs));
		const { failLines } = options;
		if (failLines instanceof RegExp ? failLines.test(text) : failLines && text.startsWith("fail")) {
			if (text.startsWith("fail slow") && options.slowMs) {
				await new Promise((resolve) => setTimeout(resolve, options.slowMs));
			}
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted failure" });
		}
		const call = options.toolCalls?.find(({ line }) => line.test(text));
		if (call !== undefined) {
			const calls = [call, ...(call.also ?? [])].map(({ tool, args }) =>
				fauxToolCall(tool, withWhy(context, tool, typeof args === "function" ? args(text) : (args ?? {}))),
			);
			return fauxAssistantMessage(call.preamble === undefined ? calls : [fauxText(call.preamble), ...calls], {
				stopReason: "toolUse",
			});
		}
		// The owner answered a Needs you (see `resumePrompt`): carry on with the answer.
		const resumed = RESUME.exec(text);
		if (resumed !== null) {
			return fauxAssistantMessage(`Carrying on with Needs you ${resumed[1]}: ${RESUME_ANSWER.exec(text)?.[1] ?? "?"}`);
		}
		// A judgment event (see `judgmentPrompt`): a suggestion for the ticket it names.
		const judged = JUDGMENT.exec(text);
		if (judged !== null) {
			return fauxAssistantMessage(`Suggestion: look into ${judged[1]} (${judged[2]}) and answer it.`);
		}
		if (image !== undefined) {
			const note = text === "" ? "no note" : JSON.stringify(text);
			return fauxAssistantMessage(`saw ${await sightOf(image)}, with ${note} (line ${lines.length})`);
		}
		return fauxAssistantMessage(`heard ${JSON.stringify(text)} (line ${lines.length})`);
	};
	// One faux provider over two cores: the paced one answers lines, the instant one answers with tools' results.
	const ids = {
		api: "faux-echo",
		provider: ECHO_MODEL.provider,
		models: [
			{ id: ECHO_MODEL.modelId },
			{ id: BLIND_MODEL.modelId, input: ["text" as const] },
			{ id: SECOND_OPINION_MODEL.modelId },
		],
	};
	const paced = createFauxCore(
		options.tokensPerSecond ? { ...ids, tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 1, max: 1 } } : ids,
	);
	const instant = createFauxCore(ids);
	for (const core of [paced, instant]) core.setResponses(Array.from({ length: 10_000 }, () => respond));
	const coreFor = (context: TranscriptContext, model: { id: string }) =>
		model.id === SECOND_OPINION_MODEL.modelId ||
		(context.messages.findLast((message) => message.role !== "system")?.role === "toolResult" && !options.paceResults)
			? instant
			: paced;
	const provider = createProvider({
		id: ECHO_MODEL.provider,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		models: paced.models,
		api: {
			stream: (model, context, streamOptions) => coreFor(context, model).stream(model, context, streamOptions),
			streamSimple: (model, context, streamOptions) =>
				coreFor(context, model).streamSimple(model, context, streamOptions),
		},
	});
	const models = createModels();
	models.setProvider(provider);
	return models;
}

/**
 * Scripted lines for Memory, as a real model might use it: `remember that <hook>: <text>` keeps a Fact in the root
 * Topic (`memory_remember`), and `what do you remember about <subject>?` reads the root Topic (`memory_topic`), then the
 * first Fact whose hook names the subject (`memory_fact`), and answers with what it read.
 */
export const memoryToolCalls: readonly ScriptedToolCall[] = [
	{
		line: /^remember that [^:]+: \S/,
		tool: "memory_remember",
		args: (line) => {
			const [, hook = "", text = ""] = /^remember that ([^:]+): ([\s\S]+)$/.exec(line) ?? [];
			return { topic: "t0", hook: hook.trim(), text: text.trim() };
		},
	},
	{
		line: /^what do you remember about .+/,
		tool: "memory_topic",
		args: { id: "t0" },
		next: [
			{
				tool: "memory_fact",
				args: (line, results) => {
					const subject = (/^what do you remember about (.+?)\??$/.exec(line)?.[1] ?? "").trim().toLowerCase();
					const facts = [...(results[0]?.text ?? "").matchAll(/^- (f\d+) \(fact\): (".*")$/gm)];
					const found = facts.find(([, , hook]) =>
						String(JSON.parse(hook ?? '""'))
							.toLowerCase()
							.includes(subject),
					);
					// No Fact names it: a read of one that doesn't exist, which says so.
					return { id: found?.[1] ?? "f0" };
				},
			},
		],
	},
];

/** A browser's side of a push subscription, for tests: its ECDH key pair and auth secret, and the keys it hands Otto. */
export type TestSubscriber = {
	readonly keys: SubscriptionKeys;
	readonly privateKey: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
	readonly auth: Bytes;
};

/** A new browser-side subscriber: what `PushManager.subscribe` makes, without a browser. */
export async function testSubscriber(): Promise<TestSubscriber> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as {
		privateKey: TestSubscriber["privateKey"];
		publicKey: TestSubscriber["privateKey"];
	};
	const raw = await exportRaw(pair.publicKey);
	const auth = crypto.getRandomValues(new Uint8Array(16));
	return { keys: { p256dh: toBase64Url(raw), auth: toBase64Url(auth) }, privateKey: pair.privateKey, auth };
}

/** Decrypt an `aes128gcm` push body (RFC 8291) as the subscriber's browser does: its plaintext, delimiter removed. */
export async function decryptPush(body: Uint8Array, subscriber: TestSubscriber): Promise<Uint8Array> {
	const salt = body.slice(0, 16);
	const idlen = body[20] ?? 0;
	const asPublic = body.slice(21, 21 + idlen);
	const ciphertext = body.slice(21 + idlen);
	const secret = await ecdh(subscriber.privateKey, asPublic);
	const uaPublic = fromBase64Url(subscriber.keys.p256dh);
	const { key, nonce } = await contentKeys(secret, subscriber.auth, uaPublic, asPublic, salt);
	const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
	let end = plain.length - 1;
	while (end >= 0 && plain[end] === 0) end--;
	if (plain[end] !== 2) throw new Error("not the last record's delimiter");
	return plain.slice(0, end);
}

/**
 * Check a push request's VAPID `Authorization` header (RFC 8292) as a push service does: its `k` is `publicKey`, the
 * JWT's ES256 signature verifies with it, and its claims. Throws when it doesn't verify.
 */
export async function verifyVapid(
	authorization: string,
	publicKey: string,
): Promise<{ aud: string; exp: number; sub?: string }> {
	const match = /^vapid t=([^,\s]+),\s*k=(\S+)$/.exec(authorization);
	if (match === null) throw new Error("not a vapid Authorization header");
	const [, jwt = "", k = ""] = match;
	if (k !== publicKey) throw new Error("the header's key isn't Otto's");
	const [header = "", body = "", signature = ""] = jwt.split(".");
	const raw = fromBase64Url(publicKey);
	const key = await crypto.subtle.importKey(
		"jwk",
		{ kty: "EC", crv: "P-256", x: toBase64Url(raw.subarray(1, 33)), y: toBase64Url(raw.subarray(33, 65)) },
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
	const ok = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		fromBase64Url(signature),
		new TextEncoder().encode(`${header}.${body}`),
	);
	if (!ok) throw new Error("the JWT's signature doesn't verify");
	const decode = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
	if (decode(header).alg !== "ES256") throw new Error("the JWT isn't ES256");
	return decode(body);
}
