import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AuthContext,
	createModels,
	InMemoryCredentialStore,
	lazyStream,
	type Models,
	type Provider,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { checkOrigin, DEFAULT_MODEL, type ModelRef, parseModelRef } from "@otto/core";

/** The settings Otto's model comes from. */
export type ModelEnv = {
	/** `provider/model-id`, the provider `anthropic` or `openai`; default Sonnet 5.5. */
	readonly OTTO_MODEL?: string;
	/** A secret: the owner's Anthropic key. Used only when `OTTO_MODEL` selects `anthropic`. */
	readonly ANTHROPIC_API_KEY?: string;
	/** A secret: the owner's OpenAI key. Used only when `OTTO_MODEL` selects `openai`. */
	readonly OPENAI_API_KEY?: string;
	/** The Anthropic API's origin; default `https://api.anthropic.com`. Tests point it at a fake on loopback. */
	readonly OTTO_ANTHROPIC_API_URL?: string;
	/** The OpenAI API's origin; default `https://api.openai.com`. Tests point it at a fake on loopback. */
	readonly OTTO_OPENAI_API_URL?: string;
};

type ProviderSettings = {
	readonly create: () => Provider;
	readonly secret: "ANTHROPIC_API_KEY" | "OPENAI_API_KEY";
	readonly apiUrl: "OTTO_ANTHROPIC_API_URL" | "OTTO_OPENAI_API_URL";
	/** A model of its catalog, for the errors that say how to fix `OTTO_MODEL`. */
	readonly example: string;
};

/** The providers Otto can talk through, each with its own secret and its own API origin setting. */
const PROVIDERS: ReadonlyMap<string, ProviderSettings> = new Map([
	[
		"anthropic",
		{
			create: anthropicProvider,
			secret: "ANTHROPIC_API_KEY",
			apiUrl: "OTTO_ANTHROPIC_API_URL",
			example: DEFAULT_MODEL,
		},
	],
	[
		"openai",
		{
			create: openaiProvider,
			secret: "OPENAI_API_KEY",
			apiUrl: "OTTO_OPENAI_API_URL",
			example: "openai/gpt-6.2-sol",
		},
	],
]);

export type ModelSelection = {
	readonly model: ModelRef;
	/** The selected provider. Its errors never hold `key`; without one, each request fails, saying which secret to set. */
	readonly provider: Provider;
	/** The selected provider's own secret; undefined when it isn't set. Never another provider's. */
	readonly key?: string;
};

/**
 * The model `OTTO_MODEL` selects, with its provider and that provider's own secret. No other setting plays a part.
 * Throws, saying what to set instead, when `OTTO_MODEL` is malformed or names a provider or a model Otto doesn't have,
 * or when the selected provider's API origin is one a key may not be sent to. A missing key doesn't throw: Otto still
 * opens, and the owner's line goes unanswered with the reason. No error holds a configured key, even one pasted into
 * `OTTO_MODEL`.
 */
export function selectModel(env: ModelEnv): ModelSelection {
	try {
		return select(env);
	} catch (error) {
		const value = env.OTTO_MODEL ?? "";
		const keys = [...PROVIDERS.values()].flatMap(({ secret }) => keyOf(env, secret) ?? []);
		const shown = keys.reduce((text, key) => redact(text, keyPattern(key)), value);
		if (shown === value) throw error;
		// Refused again from the redacted value, not by redacting the message: that quotes the provider alone too, which
		// is only a part of a key that holds a "/".
		return select({ ...env, OTTO_MODEL: shown });
	}
}

/** The key in `secret`, without the whitespace around it: a header drops that, so an error would echo it without. */
const keyOf = (env: ModelEnv, secret: ProviderSettings["secret"]) => env[secret]?.trim() || undefined;

function select(env: ModelEnv): ModelSelection {
	const model = parseModelRef(env.OTTO_MODEL);
	const value = JSON.stringify(`${model.provider}/${model.modelId}`);
	const settings = PROVIDERS.get(model.provider);
	if (settings === undefined) {
		throw new Error(
			`Otto has no provider ${JSON.stringify(model.provider)}: use ${[...PROVIDERS.keys()].join(" or ")}, such as openai/gpt-6.2-sol; got ${value}`,
		);
	}
	const { create, secret, apiUrl, example } = settings;
	const provider = at(create(), apiUrl, env[apiUrl]);
	if (!provider.getModels().some(({ id }) => id === model.modelId)) {
		throw new Error(
			`${provider.name} has no model that Otto knows by that ID: use one such as ${example}; got ${value}`,
		);
	}
	const key = keyOf(env, secret);
	return key === undefined
		? { model, provider: withoutKey(provider, secret) }
		: { model, provider: hidingKey(provider, key), key };
}

/** `provider`, failing each request before it is made with how to set its missing `secret`. */
function withoutKey(provider: Provider, secret: string): Provider {
	const resolve = async () => {
		throw new Error(
			`${secret} isn't set. Set it with "npx wrangler secret put ${secret} -c packages/host-cloudflare/wrangler.jsonc", or locally in packages/host-cloudflare/.dev.vars`,
		);
	};
	return { ...provider, auth: { apiKey: { name: secret, resolve } } };
}

/** The control characters JSON escapes with a letter, and the letter. */
const SHORT_ESCAPES: Readonly<Record<string, string>> = { "\b": "b", "\t": "t", "\n": "n", "\f": "f", "\r": "r" };

/**
 * `key` as text may show it: as it is, or with any of its characters escaped as JSON may (`\u0073`, `\/`, `\t`), also in JSON
 * quoted inside JSON. pi-ai puts some errors' raw JSON in its message, where a reader could decode the key.
 */
function keyPattern(key: string): RegExp {
	const characters = Array.from({ length: key.length }, (_, i) => {
		const hex = key.charCodeAt(i).toString(16).padStart(4, "0");
		const anyCase = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
		const literal = (key[i] as string).replace(/[\\^$.*+?()[\]{}|/-]/, "\\$&");
		// Up to 7 backslashes: an escape inside two more levels of JSON.
		const short = SHORT_ESCAPES[key[i] as string];
		return `(?:\\\\{0,7}(?:u${anyCase}|${literal})${short === undefined ? "" : `|\\\\{1,7}${short}`})`;
	});
	return new RegExp(characters.join(""), "g");
}

const redact = (text: string, pattern: RegExp) => text.replace(pattern, "[redacted]");

/** `value` with `pattern` redacted in every string, keys included. */
function redactDeep(value: unknown, pattern: RegExp): unknown {
	if (typeof value === "string") return redact(value, pattern);
	if (Array.isArray(value)) return value.map((item) => redactDeep(item, pattern));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([name, item]) => [redact(name, pattern), redactDeep(item, pattern)]),
	);
}

/**
 * `provider` with `key` removed from its errors, which can echo it, before anything stores, shows or logs them: from an
 * error response's body before pi-ai reads it, as pi-ai cuts a long one and a cut could leave part of the key; and from
 * the failed message, for an error that comes in the middle of a stream.
 */
function hidingKey(provider: Provider, key: string): Provider {
	const pattern = keyPattern(key);
	const hiding = <Options extends { fetch?: typeof fetch }>(options: Options | undefined) => {
		const send = options?.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
		return {
			...options,
			fetch: async (...args: Parameters<typeof fetch>) => {
				const response = await send(...args);
				if (response.ok) return response;
				const headers = new Headers(response.headers);
				// The body is decoded, and its length changes.
				headers.delete("content-encoding");
				headers.delete("content-length");
				const { status, statusText } = response;
				return new Response(redact(await response.text(), pattern), { status, statusText, headers });
			},
		} as Options;
	};
	async function* hidden(events: AsyncIterable<AssistantMessageEvent>): AsyncGenerator<AssistantMessageEvent> {
		for await (const event of events) {
			yield event.type === "error" ? { ...event, error: redactDeep(event.error, pattern) as AssistantMessage } : event;
		}
	}
	return {
		...provider,
		stream: (model, context, options) =>
			lazyStream(
				model,
				async () => hidden(provider.stream(model, context, hiding(options))),
				undefined,
				options?.signal,
			),
		streamSimple: (model, context, options) =>
			lazyStream(
				model,
				async () => hidden(provider.streamSimple(model, context, hiding(options))),
				undefined,
				options?.signal,
			),
	};
}

/** `provider` with every model's API at the origin `url`, when it is set. The setting is named `setting`. */
function at(provider: Provider, setting: string, url: string | undefined): Provider {
	if (!url) return provider;
	const checked = checkOrigin(url);
	if (!checked.ok) throw new Error(`${setting} ${checked.reason}`);
	const moved = <M extends { baseUrl: string }>(models: readonly M[]): M[] =>
		models.map((model) => ({
			...model,
			baseUrl: `${checked.origin}${new URL(model.baseUrl).pathname.replace(/\/$/, "")}`,
		}));
	const chat = moved(provider.getModels());
	const all = moved(provider.getAllModels?.() ?? provider.getModels());
	return { ...provider, getModels: () => chat, getAllModels: () => all };
}

/**
 * Resolves nothing. pi-ai's default reads `process.env`, where workerd can put every secret of the Worker: a provider
 * could then find a key Otto never gave it.
 */
const noAmbientAuth: AuthContext = { env: async () => undefined, fileExists: async () => false };

/** The models Otto can use: only the selected provider's, with only that provider's own secret. */
export async function selectedModels(env: ModelEnv): Promise<Models> {
	const { provider, key } = selectModel(env);
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials, authContext: noAmbientAuth });
	if (key !== undefined) await credentials.modify(provider.id, async () => ({ type: "api_key", key }));
	models.setProvider(provider);
	return models;
}
