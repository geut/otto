// End to end: the real teardown command, run as the owner runs it after the real setup, against the fake Cloudflare
// API and the stand-in `wrangler`, which play the account and record what they were asked, in one trail.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeCloudflare } from "./fake-cloudflare.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const setupCli = join(root, "packages/deploy/src/setup-cli.ts");
const teardownCli = join(root, "packages/deploy/src/teardown-cli.ts");
const fakeWrangler = join(root, "packages/deploy/test/fake-wrangler.ts");

const accountId = "acc-e2e";
const apiToken = "cf-e2e-api-token-0123456789";
const hostname = "otto.example.com";
const ownerEmail = "owner@example.com";

type Run = { code: number | null; stdout: string; stderr: string };

describe("npm run teardown", () => {
	let fake: Awaited<ReturnType<typeof startFakeCloudflare>>;
	let home: string;

	const command = (
		cli: string,
		args: string[],
		{ env = {}, input = "" }: { env?: Record<string, string>; input?: string },
	) =>
		new Promise<Run>((resolve) => {
			const child = spawn(process.execPath, [cli, ...args], {
				cwd: root,
				env: {
					...process.env,
					CLOUDFLARE_API_TOKEN: "",
					CLOUDFLARE_ACCOUNT_ID: "",
					OTTO_HOME: home,
					OTTO_CLOUDFLARE_API_URL: fake.baseUrl,
					OTTO_WRANGLER: fakeWrangler,
					OTTO_SETUP_WAIT_SECONDS: "0",
					FAKE_WRANGLER_REPORT: `${new URL(fake.baseUrl).origin}/__wrangler`,
					...env,
				},
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => (stdout += chunk));
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.stdin.end(input);
			child.on("exit", (code) => resolve({ code, stdout, stderr }));
		});
	/** Teardown, answering its question and typing the API token (hidden), as the owner would. */
	const teardown = (input = `y\n${apiToken}\n`) => command(teardownCli, [], { input });
	const empty = () => fake.workers.size + fake.domains.size + fake.apps.size + fake.tokens.size === 0;

	beforeEach(async () => {
		fake = await startFakeCloudflare({ accountId, apiToken });
		home = mkdtempSync(join(tmpdir(), "otto-"));
		const setup = await command(setupCli, ["--hostname", hostname, "--email", ownerEmail, "--account-id", accountId], {
			env: { CLOUDFLARE_API_TOKEN: apiToken },
		});
		expect(setup.code, setup.stderr).toBe(0);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.domains.size).toBe(1);
		fake.calls.length = 0;
	});
	afterEach(async () => {
		await fake.close();
		rmSync(home, { recursive: true, force: true });
	});

	it("asks, then deletes the Worker, its custom domain, the app, then the token, and the credentials", async () => {
		const [token] = [...fake.tokens.values()];
		const [app] = [...fake.apps.values()];
		const run = await teardown();
		expect(run.code, run.stderr).toBe(0);
		expect(run.stderr).toContain("Go ahead? [y/N]");
		expect(run.stdout).toContain(`the Access app ${app?.name}`);
		expect(`${run.stdout}${run.stderr}`).not.toContain(apiToken);
		expect(fake.trail().map((call) => call.replace(/\/[0-9a-f-]{36}$/, "/:id"))).toEqual([
			"GET /workers/scripts/otto/settings",
			"WRANGLER delete",
			"DELETE /workers/domains/:id",
			"GET /workers/domains",
			"DELETE /access/apps/:id",
			"DELETE /access/service_tokens/:id",
		]);
		expect(fake.trail()).toContain(`DELETE /access/apps/${app?.id}`);
		expect(fake.trail()).toContain(`DELETE /access/service_tokens/${token?.id}`);
		// wrangler gets the API token in its environment, never on its command line.
		expect(fake.calls.find((call) => call.method === "WRANGLER")?.body).toMatchObject({ apiToken, accountId });
		expect(empty()).toBe(true);
		expect(existsSync(join(home, "credentials.json"))).toBe(false);
		expect(existsSync(join(home, "cloudflare.json"))).toBe(false);
		expect(run.stdout).toContain("Worker otto: deleted");
		expect(run.stdout).toContain(`Service token ${token?.name}: deleted`);
	});

	it("reports what is already gone, and carries on with the rest", async () => {
		const [app] = [...fake.apps.values()];
		fake.workers.clear();
		fake.domains.clear();
		fake.apps.clear();
		const run = await teardown();
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain("Worker otto: already gone");
		expect(run.stdout).toContain(`Custom domain ${hostname}: already gone`);
		expect(run.stdout).toContain(`Access app ${app?.name}: already gone`);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(empty()).toBe(true);
		expect(existsSync(join(home, "credentials.json"))).toBe(false);
	});

	it("reports a failed deletion with Cloudflare's error, exits non-zero, and finishes the job when run again", async () => {
		const [token] = [...fake.tokens.values()];
		fake.failing.set("DELETE /access/service_tokens/:id", { status: 500, code: 10001, message: "Internal error" });
		const run = await teardown();
		expect(run.code).toBe(1);
		expect(run.stdout).toContain(
			`Service token ${token?.name}: failed: Cloudflare API DELETE /accounts/${accountId}/access/service_tokens/${token?.id} failed (HTTP 500): [10001] Internal error`,
		);
		expect(run.stderr).toContain("run it again");
		expect(fake.tokens.size).toBe(1);
		expect(fake.workers.size + fake.domains.size + fake.apps.size).toBe(0);

		fake.failing.clear();
		fake.calls.length = 0;
		const again = await teardown();
		expect(again.code, again.stderr).toBe(0);
		expect(fake.trail()).toContain(`DELETE /access/service_tokens/${token?.id}`);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(empty()).toBe(true);
		expect(existsSync(join(home, "credentials.json"))).toBe(false);
	});

	it("stops at a failed Worker deletion with Access still in place, and finishes when run again", async () => {
		fake.failing.set("WRANGLER delete", { status: 500, code: 0, message: "" });
		const run = await teardown();
		expect(run.code).toBe(1);
		expect(run.stdout).toContain("Worker otto: failed: wrangler delete failed (exit 1)");
		expect(fake.trail().some((call) => call.startsWith("DELETE /access/"))).toBe(false);
		expect(fake.apps.size).toBe(1);

		fake.failing.clear();
		const again = await teardown();
		expect(again.code, again.stderr).toBe(0);
		expect(empty()).toBe(true);
	});

	it("counts a Worker that went before wrangler could delete it as gone, and carries on", async () => {
		fake.failing.set("WRANGLER delete", { status: 500, code: 0, message: "", after: true });
		const run = await teardown();
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain("Worker otto: already gone");
		expect(empty()).toBe(true);
	});

	it("removes nothing unless the owner says yes", async () => {
		const run = await teardown("n\n");
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("Nothing removed.");
		expect(fake.calls).toEqual([]);
		expect(existsSync(join(home, "credentials.json"))).toBe(true);
	});

	it("says there is nothing to tear down once it's done", async () => {
		expect((await teardown()).code).toBe(0);
		const again = await teardown();
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("Nothing to tear down");
	});
});
