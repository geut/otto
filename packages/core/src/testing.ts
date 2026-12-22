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
import type { ModelRef } from "./model.ts";

export const ECHO_MODEL: ModelRef = { provider: "faux", modelId: "faux-1" };

export type EchoModelOptions = {
	/** Before answering (or calling a tool for) a line that starts with "slow", wait this long (to stop a run midway). */
	readonly slowMs?: number;
	/**
	 * A line starting with "fail" gets a model error instead of an answer (after `slowMs`, when it also starts with
	 * "fail slow"), so its run fails.
	 */
	readonly failLines?: boolean;
	/** Counts the model's requests. */
	readonly calls?: { count: number };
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
	readonly also?: ReadonlyArray<Omit<ScriptedToolCall, "line" | "also">>;
};

type Part = { type: string; text?: string };
const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: ((content as Part[] | undefined) ?? []).map((part) => part.text ?? "").join("");

/** The first line of what the model is told about a judgment event: the ticket and the kind. */
const JUDGMENT = /^A judgment event from the factory on ticket (\S+): (\w+)\./;

/** What the model is told when the owner answers a Needs you: its ID, and the answer's line. */
const RESUME = /^The owner answered Needs you (\S+)\./;
const RESUME_ANSWER = /^The owner's answer(?:, in their own words)?: (.*)$/m;

/**
 * Answers each line with `heard "<line>" (line <n>)`, where n counts the owner's lines the model can see: a
 * Conversation that carries on shows a growing n.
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
	const respond: FauxResponseFactory = async (context: TranscriptContext) => {
		if (options.calls) options.calls.count += 1;
		// The turn's tool results, oldest first: the model answers with them.
		const results: ToolResultSeen[] = [];
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const message = context.messages[i];
			if (message?.role !== "toolResult") break;
			results.unshift({ tool: message.toolName, text: textOf(message.content), isError: message.isError });
		}
		if (results.length > 0) {
			const answer = (result: ToolResultSeen) =>
				options.answerWith?.(result) ?? `${result.tool} ${result.isError ? "failed" : "answered"}: ${result.text}`;
			return fauxAssistantMessage(results.map(answer).join("\n"));
		}
		const lines = context.messages.filter((message) => message.role === "user");
		const text = textOf(lines.at(-1)?.content);
		if (text.startsWith("slow") && options.slowMs) await new Promise((resolve) => setTimeout(resolve, options.slowMs));
		if (options.failLines && text.startsWith("fail")) {
			if (text.startsWith("fail slow") && options.slowMs) {
				await new Promise((resolve) => setTimeout(resolve, options.slowMs));
			}
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted failure" });
		}
		const call = options.toolCalls?.find(({ line }) => line.test(text));
		if (call !== undefined) {
			const calls = [call, ...(call.also ?? [])].map(({ tool, args }) =>
				fauxToolCall(tool, typeof args === "function" ? args(text) : (args ?? {})),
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
		return fauxAssistantMessage(`heard ${JSON.stringify(text)} (line ${lines.length})`);
	};
	// One faux provider over two cores: the paced one answers lines, the instant one answers with tools' results.
	const ids = { api: "faux-echo", provider: ECHO_MODEL.provider };
	const paced = createFauxCore(
		options.tokensPerSecond ? { ...ids, tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 1, max: 1 } } : ids,
	);
	const instant = createFauxCore(ids);
	for (const core of [paced, instant]) core.setResponses(Array.from({ length: 1000 }, () => respond));
	const coreFor = (context: TranscriptContext) =>
		context.messages.at(-1)?.role === "toolResult" && !options.paceResults ? instant : paced;
	const provider = createProvider({
		id: ECHO_MODEL.provider,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		models: paced.models,
		api: {
			stream: (model, context, streamOptions) => coreFor(context).stream(model, context, streamOptions),
			streamSimple: (model, context, streamOptions) => coreFor(context).streamSimple(model, context, streamOptions),
		},
	});
	const models = createModels();
	models.setProvider(provider);
	return models;
}
