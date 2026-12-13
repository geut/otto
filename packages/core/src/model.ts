/** A model as pi-ai names it. */
export type ModelRef = { readonly provider: string; readonly modelId: string };

export const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";

/** Parse `provider/model-id`; empty or absent means {@link DEFAULT_MODEL}. */
export function parseModelRef(value: string | undefined): ModelRef {
	const text = value?.trim() || DEFAULT_MODEL;
	const slash = text.indexOf("/");
	if (slash <= 0 || slash === text.length - 1) {
		throw new Error(`A model is "provider/model-id", such as ${DEFAULT_MODEL}; got ${JSON.stringify(text)}`);
	}
	return { provider: text.slice(0, slash), modelId: text.slice(slash + 1) };
}
