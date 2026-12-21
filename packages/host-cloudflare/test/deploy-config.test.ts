// The deployed Worker's config: only the owner's hostname, behind Access, ever serves it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => {
	const text = readFileSync(new URL(path, import.meta.url), "utf8");
	// JSONC: drop whole-line comments.
	return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown> & { vars?: Record<string, string> };
};

describe("the deploy config", () => {
	const config = read("../wrangler.jsonc");

	it("publishes no workers.dev or preview URL", () => {
		expect(config.workers_dev).toBe(false);
		expect(config.preview_urls).toBe(false);
	});

	it("gives Otto a daily budget of 2,000,000 tokens until the owner sets one", () => {
		expect(config.vars?.OTTO_DAILY_BUDGET_TOKENS).toBe("2000000");
	});

	it("never lets requests through without Access", () => {
		expect(config.vars?.OTTO_LOCAL_DEV).toBeUndefined();
	});
});
