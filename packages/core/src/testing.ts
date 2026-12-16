// A scripted model for tests: no key, no network.
import { createModels, type Models } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "./model.ts";

export const ECHO_MODEL: ModelRef = { provider: "faux", modelId: "faux-1" };

export type EchoModelOptions = {
	/** Before answering a line that starts with "slow", wait this long (to stop a run midway). */
	readonly slowMs?: number;
	/** Counts the model's requests. */
	readonly calls?: { count: number };
	/** Stream each answer at about this many tokens (a token is 4 characters) per second; at once by default. */
	readonly tokensPerSecond?: number;
};

/**
 * Answers each line with `heard "<line>" (line <n>)`, where n counts the owner's lines the model can see: a
 * Conversation that carries on shows a growing n.
 */
export function echoModels(options: EchoModelOptions = {}): Models {
	const faux = fauxProvider(
		options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 1, max: 1 } } : {},
	);
	faux.setResponses(
		Array.from({ length: 1000 }, () => async (context: { messages: Array<{ role: string; content: unknown }> }) => {
			if (options.calls) options.calls.count += 1;
			const lines = context.messages.filter((message) => message.role === "user");
			const last = lines.at(-1)?.content;
			const text =
				typeof last === "string"
					? last
					: ((last as Array<{ type: string; text?: string }> | undefined) ?? [])
							.map((part) => part.text ?? "")
							.join("");
			if (text.startsWith("slow") && options.slowMs)
				await new Promise((resolve) => setTimeout(resolve, options.slowMs));
			return fauxAssistantMessage(`heard ${JSON.stringify(text)} (line ${lines.length})`);
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}
