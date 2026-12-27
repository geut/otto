import { afterEach, describe, expect, it, vi } from "vitest";
import { selectedModels, selectModel, selectSecondOpinion } from "../src/model.ts";

const ANTHROPIC = "sk-ant-api-test-key";
const OPENAI = "sk-proj-test-key";
const both = { ANTHROPIC_API_KEY: ANTHROPIC, OPENAI_API_KEY: OPENAI };

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Why `OTTO_MODEL` is refused, with both keys set: the message never shows one. */
function refusal(OTTO_MODEL: string): string {
	try {
		selectModel({ ...both, OTTO_MODEL });
	} catch (error) {
		const { message } = error as Error;
		for (const key of Object.values(both)) expect(message).not.toContain(key);
		return message;
	}
	throw new Error(`${OTTO_MODEL} was not refused`);
}

/** How asking the selected model ends, as the Harness asks it. */
async function fail(env: Parameters<typeof selectModel>[0]) {
	return failWith(selectModel, env);
}

/** The same, for the model `select` picks: Otto's or the Second opinion's. */
async function failWith(select: typeof selectModel, env: Parameters<typeof selectModel>[0]) {
	const models = await selectedModels(env);
	const { provider, modelId } = select(env).model;
	const model = models.getModel(provider, modelId);
	if (model === undefined) throw new Error(`no model ${provider}/${modelId}`);
	return models.completeSimple(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] });
}

describe("the model OTTO_MODEL selects", () => {
	it.each([
		[undefined, "anthropic", "claude-sonnet-5-5", ANTHROPIC],
		["", "anthropic", "claude-sonnet-5-5", ANTHROPIC],
		["anthropic/claude-opus-5", "anthropic", "claude-opus-5", ANTHROPIC],
		["openai/gpt-6.2-sol", "openai", "gpt-6.2-sol", OPENAI],
	])("%s: its provider, model and own key only", async (OTTO_MODEL, provider, modelId, key) => {
		const selected = selectModel({ ...both, OTTO_MODEL });
		expect(selected.model).toEqual({ provider, modelId });
		expect(selected.provider.id).toBe(provider);
		expect(selected.key).toBe(key);

		const models = await selectedModels({ ...both, OTTO_MODEL });
		expect(models.getProviders().map(({ id }) => id)).toEqual([provider]);
		expect(models.getModel(provider, modelId)?.id).toBe(modelId);
		expect((await models.getAuth(provider))?.auth).toEqual({ apiKey: key });
	});

	it.each([
		["openai/gpt-6.2-sol", { ANTHROPIC_API_KEY: ANTHROPIC }],
		["anthropic/claude-sonnet-5-5", { OPENAI_API_KEY: OPENAI }],
	])("%s without its own secret has no key, whatever else is set", async (OTTO_MODEL, secrets) => {
		// Where `nodejs_compat` can put the Worker's secrets: pi-ai reads these by default.
		vi.stubEnv("OPENAI_API_KEY", "sk-ambient");
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "sk-ambient");
		const { model, key } = selectModel({ ...secrets, OTTO_MODEL });
		expect(key).toBeUndefined();
		const request = vi.spyOn(globalThis, "fetch");
		const failed = await fail({ ...secrets, OTTO_MODEL });
		expect(request).not.toHaveBeenCalled();
		// It says which secret to set and how, deployed and locally.
		const secret = model.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
		expect(failed.errorMessage).toContain(`${secret} isn't set`);
		expect(failed.errorMessage).toContain(
			`npx wrangler secret put ${secret} -c packages/host-cloudflare/wrangler.jsonc`,
		);
		expect(failed.errorMessage).toContain("packages/host-cloudflare/.dev.vars");
		expect(JSON.stringify(failed)).not.toContain("sk-");
	});

	it("takes a key without the whitespace around it, and a blank one as not set", () => {
		expect(selectModel({ ANTHROPIC_API_KEY: ` ${ANTHROPIC}\n` }).key).toBe(ANTHROPIC);
		expect(selectModel({ ANTHROPIC_API_KEY: " \n" }).key).toBeUndefined();
	});

	it.each(["faux/faux-1", "openrouter/x", "toString/x"])("refuses %s: not a provider Otto has", async (OTTO_MODEL) => {
		const message = refusal(OTTO_MODEL);
		expect(message).toContain(JSON.stringify(OTTO_MODEL));
		expect(message).toContain("anthropic or openai");
		expect(message).toContain("openai/gpt-6.2-sol");
		await expect(selectedModels({ ...both, OTTO_MODEL })).rejects.toThrow(message);
	});

	it.each([
		["openai/gpt-nope", "openai/gpt-6.2-sol"],
		["openai/claude-sonnet-5-5", "openai/gpt-6.2-sol"],
		["anthropic/claude-nope", "anthropic/claude-sonnet-5-5"],
	])("refuses %s: not a model of that provider, unlike %s", async (OTTO_MODEL, example) => {
		const message = refusal(OTTO_MODEL);
		expect(message).toContain(JSON.stringify(OTTO_MODEL));
		expect(message).toContain(example);
		expect(selectModel({ ...both, OTTO_MODEL: example }).provider.id).toBe(example.split("/")[0]);
		await expect(selectedModels({ ...both, OTTO_MODEL })).rejects.toThrow(message);
	});

	it("still refuses a malformed value", () => {
		expect(refusal("sonnet")).toMatch(/provider\/model-id.*got "sonnet"/);
	});

	it.each([
		["openai/gpt-6.2-sol", OPENAI],
		["anthropic/claude-sonnet-5-5", ANTHROPIC],
	])("%s: removes the key from the provider's error, even where pi-ai cuts it", async (OTTO_MODEL, key) => {
		// pi-ai cuts OpenAI's error body at 4,000 characters: some of these cuts fall inside the key.
		for (const padding of [0, 3_900, 3_950, 3_960, 3_970, 3_980, 3_990]) {
			const message = `${"x".repeat(padding)}Incorrect API key provided: ${key}.`;
			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				Response.json({ type: "error", error: { type: "authentication_error", message } }, { status: 401 }),
			);
			const failed = await fail({ ...both, OTTO_MODEL });
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("401");
			expect(JSON.stringify(failed)).not.toContain(key.slice(0, 8));
			if (padding === 0) expect(failed.errorMessage).toContain("Incorrect API key provided: [redacted].");
		}
	});

	it("removes the key from an error in the middle of a stream", async () => {
		const event = { type: "error", code: "invalid_api_key", message: `bad key ${OPENAI}` };
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const failed = await fail({ ...both, OTTO_MODEL: "openai/gpt-6.2-sol" });
		expect(failed.errorMessage).toContain("bad key [redacted]");
		expect(JSON.stringify(failed)).not.toContain(OPENAI);
	});

	it.each([
		["openai/gpt-6.2-sol", OPENAI],
		["anthropic/claude-sonnet-5-5", ANTHROPIC],
	])("%s: removes a key with JSON escapes from errors, in a stream and in a body", async (OTTO_MODEL, key) => {
		const unicode = [...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
		const mixed = key.replace("s", "\\u0073").replace("k", "\\u006B").replaceAll("-", "\\u002d");
		for (const escaped of [unicode, mixed]) {
			// Raw JSON, as JSON.stringify never escapes these characters itself.
			const message = `"message":"bad key ${escaped}."`;
			const data = `{"type":"error","code":"invalid",${message},"error":{"type":"api_error",${message}}}`;
			expect(JSON.parse(data).error.message).toBe(`bad key ${key}.`);
			for (const answer of [
				() => new Response(`event: error\ndata: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } }),
				() => new Response(data, { status: 401, headers: { "content-type": "application/json" } }),
			]) {
				vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());
				const failed = await fail({ ...both, OTTO_MODEL });
				expect(failed.errorMessage).toContain("bad key [redacted].");
				// Nothing left to decode, whatever the message quotes as JSON.
				const decoded = JSON.stringify(failed).replace(/\\+u([0-9a-f]{4})/gi, (_, hex) =>
					String.fromCharCode(Number.parseInt(hex, 16)),
				);
				expect(decoded).not.toContain(key.slice(3));
			}
		}
	});

	it.each([
		["openai/gpt-6.2-sol", "OPENAI_API_KEY"],
		["anthropic/claude-sonnet-5-5", "ANTHROPIC_API_KEY"],
	])(
		"%s: removes a key holding a tab, a quote and a backslash from errors as JSON writes it",
		async (OTTO_MODEL, secret) => {
			// Not a real key's characters, but a header takes them, so a provider can echo them.
			const key = 'sk-left\tmiddle"quoted\\right';
			const message = `bad key ${key}.`;
			const error = { type: "error", code: "invalid", message, error: { type: "api_error", message } };
			// Serialized once, and as a proxy that quotes the provider's JSON in its own would.
			const quoting = JSON.stringify(error);
			const nested = { ...error, message: quoting, error: { type: "api_error", message: quoting } };
			for (const data of [quoting, JSON.stringify(nested)]) {
				expect(data).toContain("left\\");
				for (const answer of [
					() => new Response(`event: error\ndata: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } }),
					() => new Response(data, { status: 401, headers: { "content-type": "application/json" } }),
				]) {
					const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());
					const failed = await fail({ [secret]: key, OTTO_MODEL });
					expect(request).toHaveBeenCalled();
					expect(failed.errorMessage).toContain("bad key [redacted].");
					expect(JSON.stringify(failed)).not.toMatch(/left|middle|quoted|right/);
				}
			}
		},
	);

	it.each([
		[OPENAI, '"[redacted]"'],
		[` ${ANTHROPIC} `, '"[redacted]"'],
		[`openai/${OPENAI}`, '"openai/[redacted]"'],
		[`openai/${ANTHROPIC}`, '"openai/[redacted]"'],
		[`${ANTHROPIC}/claude-sonnet-5-5`, '"[redacted]/claude-sonnet-5-5"'],
	])("refuses a key pasted into OTTO_MODEL (%s) without showing it", (OTTO_MODEL, shown) => {
		const message = refusal(OTTO_MODEL);
		expect(message).toContain(`got ${shown}`);
		expect(message).toMatch(/such as (openai|anthropic)\//);
	});

	it("shows no part of a pasted key that holds a slash, a quote or a backslash", () => {
		const key = 'left"part/right\\part';
		for (const OTTO_MODEL of [key, `openai/${key}`]) {
			const refused = () => selectModel({ OPENAI_API_KEY: key, OTTO_MODEL });
			expect(refused).toThrow("[redacted]");
			expect(refused).not.toThrow(/left|right/);
		}
	});

	it("points only the selected provider at its own API origin setting, keeping the API's path", async () => {
		const urls = { OTTO_OPENAI_API_URL: "http://127.0.0.1:1", OTTO_ANTHROPIC_API_URL: "http://127.0.0.1:2" };
		const openai = await selectedModels({ ...urls, OTTO_MODEL: "openai/gpt-6.2-sol" });
		expect(new Set(openai.getAllModels().map(({ baseUrl }) => baseUrl))).toEqual(new Set(["http://127.0.0.1:1/v1"]));
		const anthropic = await selectedModels(urls);
		expect(new Set(anthropic.getAllModels().map(({ baseUrl }) => baseUrl))).toEqual(new Set(["http://127.0.0.1:2"]));
		const real = await selectedModels({ OTTO_MODEL: "openai/gpt-6.2-sol" });
		expect(real.getModel("openai", "gpt-6.2-sol")?.baseUrl).toBe("https://api.openai.com/v1");
	});

	it("refuses an API origin a key may not be sent to", () => {
		expect(() => selectModel({ OTTO_ANTHROPIC_API_URL: "http://example.com" })).toThrow(
			/^OTTO_ANTHROPIC_API_URL must be https:\/\//,
		);
	});
});

describe("the Second opinion's model", () => {
	/** Why `OTTO_SECOND_OPINION_MODEL` is refused, with both keys set: the message never shows one. */
	const refusedFor = (OTTO_MODEL: string | undefined, OTTO_SECOND_OPINION_MODEL: string): string => {
		try {
			selectSecondOpinion({ ...both, OTTO_MODEL, OTTO_SECOND_OPINION_MODEL });
		} catch (error) {
			const { message } = error as Error;
			for (const key of Object.values(both)) expect(message).not.toContain(key);
			return message;
		}
		throw new Error(`${OTTO_SECOND_OPINION_MODEL} was not refused`);
	};

	it.each([
		[undefined, "anthropic/claude-opus-5-5"],
		["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"],
		["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"],
		["openai/gpt-6.2-sol", "openai/gpt-6.2-astra"],
		["openai/gpt-6.2-astra", "openai/gpt-6.2-sol"],
	])("by default, for an Otto on %s, is %s, with no second key", async (OTTO_MODEL, expected) => {
		for (const unset of [undefined, "", " "]) {
			const env = { ...both, OTTO_MODEL, OTTO_SECOND_OPINION_MODEL: unset };
			const { model } = selectSecondOpinion(env);
			expect(`${model.provider}/${model.modelId}`).toBe(expected);
			expect(model).not.toEqual(selectModel(env).model);
			const models = await selectedModels(env);
			expect(models.getProviders().map(({ id }) => id)).toEqual([model.provider]);
			expect(models.getModel(model.provider, model.modelId)?.id).toBe(model.modelId);
		}
	});

	it.each([
		["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"],
		["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
	])("with Otto on %s and the Second opinion on %s, sends each provider only its own key", async (own, other) => {
		const env = { ...both, OTTO_MODEL: own, OTTO_SECOND_OPINION_MODEL: other };
		for (const [select, name] of [
			[selectModel, own],
			[selectSecondOpinion, other],
		] as const) {
			const request = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => Response.json({ error: { message: "no" } }, { status: 401 }));
			await failWith(select, env);
			expect(request).toHaveBeenCalledOnce();
			const sent = new Request(...(request.mock.calls[0] as Parameters<typeof fetch>));
			const openai = name.startsWith("openai/");
			expect(new URL(sent.url).host).toBe(openai ? "api.openai.com" : "api.anthropic.com");
			expect(sent.headers.get(openai ? "authorization" : "x-api-key")).toBe(openai ? `Bearer ${OPENAI}` : ANTHROPIC);
			const all = JSON.stringify([...sent.headers]) + (await sent.text());
			expect(all).not.toContain(openai ? ANTHROPIC : OPENAI);
			vi.restoreAllMocks();
		}
	});

	it("removes both keys from either provider's errors, also when one key begins with the other", async () => {
		const keys = { ANTHROPIC_API_KEY: "sk-shared", OPENAI_API_KEY: "sk-shared-and-longer" };
		const env = { ...keys, OTTO_SECOND_OPINION_MODEL: "openai/gpt-6.2-sol" };
		vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json(
				{ type: "error", error: { type: "e", message: `${keys.OPENAI_API_KEY}, ${keys.ANTHROPIC_API_KEY}.` } },
				{ status: 401 },
			),
		);
		for (const select of [selectModel, selectSecondOpinion]) {
			const failed = await failWith(select, env);
			expect(failed.errorMessage).toContain("[redacted], [redacted].");
			expect(JSON.stringify(failed)).not.toMatch(/sk-shared|longer/);
		}
	});

	it("without its provider's key, still opens; asking it says which secret to set, and Otto's own key isn't used", async () => {
		const env = { ANTHROPIC_API_KEY: ANTHROPIC, OTTO_SECOND_OPINION_MODEL: "openai/gpt-6.2-sol" };
		expect(selectSecondOpinion(env).key).toBeUndefined();
		const request = vi.spyOn(globalThis, "fetch");
		const failed = await failWith(selectSecondOpinion, env);
		expect(request).not.toHaveBeenCalled();
		expect(failed.errorMessage).toContain("npx wrangler secret put OPENAI_API_KEY");
	});

	it.each([
		[undefined, "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"],
		["anthropic/claude-opus-5-5", " anthropic/claude-opus-5-5 ", "anthropic/claude-sonnet-5-5"],
		["openai/gpt-6.2-sol", "openai/gpt-6.2-sol", "openai/gpt-6.2-astra"],
	])("with Otto on %s, refuses the same model (%s), and suggests %s", async (OTTO_MODEL, same, suggested) => {
		const message = refusedFor(OTTO_MODEL, same);
		expect(message).toContain("must differ from Otto's own");
		expect(message).toContain(`such as ${suggested}; got "${same.trim()}"`);
		await expect(selectedModels({ ...both, OTTO_MODEL, OTTO_SECOND_OPINION_MODEL: same })).rejects.toThrow(message);
	});

	it.each([
		["opus", /provider\/model-id.*got "opus"/],
		["openrouter/x", /anthropic or openai, such as openai\/gpt-6\.2-astra; got "openrouter\/x"/],
		["openai/gpt-nope", /such as openai\/gpt-6\.2-astra; got "openai\/gpt-nope"/],
		// Not a suggestion of Otto's own model.
		["anthropic/claude-nope", /such as anthropic\/claude-opus-5-5; got "anthropic\/claude-nope"/],
		[OPENAI, /got "\[redacted\]"/],
		[`openai/${ANTHROPIC}`, /got "openai\/\[redacted\]"/],
	])("refuses %s", async (value, reason) => {
		const message = refusedFor(undefined, value);
		expect(message).toMatch(reason);
		await expect(selectedModels({ ...both, OTTO_SECOND_OPINION_MODEL: value })).rejects.toThrow(message);
	});
});
