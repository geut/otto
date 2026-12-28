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

	it("keeps the GitHub token out of vars: it is a secret, named in a comment", () => {
		expect(config.vars?.OTTO_GITHUB_TOKEN).toBeUndefined();
		const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		expect(text).toContain("npx wrangler secret put OTTO_GITHUB_TOKEN -c packages/host-cloudflare/wrangler.jsonc");
		expect(text).not.toMatch(/github_pat_[A-Za-z0-9]/);
	});

	it("keeps the GitHub App's key out of vars: it is a secret put from its file, named in a comment", () => {
		expect(config.vars?.OTTO_GITHUB_APP_PRIVATE_KEY).toBeUndefined();
		const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		expect(text).toContain(
			"npx wrangler secret put OTTO_GITHUB_APP_PRIVATE_KEY -c packages/host-cloudflare/wrangler.jsonc < key.pem",
		);
		expect(text).not.toContain("PRIVATE KEY-----");
		for (const name of ["OTTO_GITHUB_APP_ID", "OTTO_GITHUB_APP_INSTALLATION_ID", "OTTO_GITHUB_REPOS"]) {
			expect(config.vars?.[name]).toBeUndefined();
			expect(text).toContain(name);
		}
	});

	it("keeps the Notion token out of vars: it is a secret, named in a comment", () => {
		expect(config.vars?.OTTO_NOTION_TOKEN).toBeUndefined();
		const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		expect(text).toContain("npx wrangler secret put OTTO_NOTION_TOKEN -c packages/host-cloudflare/wrangler.jsonc");
		expect(text).not.toMatch(/(ntn|secret)_[A-Za-z0-9]{10,}/);
	});

	it("keeps the Linear client ID and secret out of vars: they are secrets, named in a comment", () => {
		const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		for (const name of ["OTTO_LINEAR_CLIENT_ID", "OTTO_LINEAR_CLIENT_SECRET"]) {
			expect(config.vars?.[name]).toBeUndefined();
			expect(text).toContain(`npx wrangler secret put ${name} -c packages/host-cloudflare/wrangler.jsonc`);
		}
	});

	it("talks with Anthropic's Sonnet 5.5 until the owner selects another model", () => {
		expect(config.vars?.OTTO_MODEL).toBe("anthropic/claude-sonnet-5-5");
	});

	it("leaves the Second opinion's model to its default, which follows OTTO_MODEL's provider, and documents it", () => {
		expect(config.vars?.OTTO_SECOND_OPINION_MODEL).toBeUndefined();
		for (const path of ["../wrangler.jsonc", "../.dev.vars.example"]) {
			const text = readFileSync(new URL(path, import.meta.url), "utf8");
			expect(text).toContain("OTTO_SECOND_OPINION_MODEL");
			expect(text).toContain("anthropic/claude-opus-5-5 or openai/gpt-6.2-astra");
		}
	});

	it("keeps the model providers' keys and API origins out of vars: the keys are secrets, named in a comment", () => {
		for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OTTO_ANTHROPIC_API_URL", "OTTO_OPENAI_API_URL"]) {
			expect(config.vars?.[name]).toBeUndefined();
		}
		const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
			expect(text).toContain(`npx wrangler secret put ${name} -c packages/host-cloudflare/wrangler.jsonc`);
		}
		expect(text).not.toMatch(/sk-[A-Za-z0-9]/);
	});

	it("keeps secrets out of process.env, where the providers' SDKs look for credentials", () => {
		expect(config.compatibility_flags).toContain("nodejs_compat_do_not_populate_process_env");
	});

	it("never lets requests through without Access", () => {
		expect(config.vars?.OTTO_LOCAL_DEV).toBeUndefined();
	});
});
