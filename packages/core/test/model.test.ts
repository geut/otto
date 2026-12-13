import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, parseModelRef } from "../src/model.ts";

describe("parseModelRef", () => {
	it("defaults to Sonnet 5.5", () => {
		expect(DEFAULT_MODEL).toBe("anthropic/claude-sonnet-5-5");
		expect(parseModelRef(undefined)).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
		expect(parseModelRef("  ")).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
	});

	it("splits at the first slash", () => {
		expect(parseModelRef("openrouter/anthropic/claude-opus-5-5")).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-opus-5-5",
		});
	});

	it.each(["sonnet", "/claude", "anthropic/"])("refuses %j", (value) => {
		expect(() => parseModelRef(value)).toThrow(/provider\/model-id/);
	});
});
