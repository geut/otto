import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialsPath } from "../../factory-bridge/src/config.ts";
import { Cloudflare } from "../src/cloudflare.ts";
import { readState, setup, statePath, WRANGLER_CONFIG, writePrivate } from "../src/setup.ts";
import { deleteArgs, describeState, teardown } from "../src/teardown.ts";
import { startFakeCloudflare } from "./fake-cloudflare.ts";

const accountId = "acc123";
const apiToken = "cf-api-token-very-secret";
const hostname = "otto.example.com";
const ownerEmail = "owner@example.com";

describe("teardown against a fake Cloudflare API", () => {
	let fake: Awaited<ReturnType<typeof startFakeCloudflare>>;
	let home: string;
	let lines: string[];
	const wrangler = async (args: string[]) => {
		if (!fake.wrangler(args)) throw new Error(`wrangler ${args[0]} failed (exit 1)`);
	};
	const cloudflare = () => new Cloudflare({ apiToken, accountId, baseUrl: fake.baseUrl });
	const runSetup = () =>
		setup({ hostname, ownerEmail, accountId, home, cloudflare: cloudflare(), wrangler, log: () => {} });
	const run = (overrides: { wrangler?: (args: string[]) => Promise<void> } = {}) =>
		teardown({
			home,
			cloudflare: cloudflare(),
			wrangler: overrides.wrangler ?? wrangler,
			log: (line) => lines.push(line),
		});

	beforeEach(async () => {
		fake = await startFakeCloudflare({ accountId, apiToken });
		home = mkdtempSync(join(tmpdir(), "otto-teardown-"));
		lines = [];
	});
	afterEach(async () => {
		await fake.close();
		rmSync(home, { recursive: true, force: true });
	});

	it("deletes the Worker, its leftover custom domain, then the app, then the token, and the credentials", async () => {
		const made = await runSetup();
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.domains.size).toBe(1);
		const [domain] = [...fake.domains.keys()];
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.trail()).toEqual([
			"GET /workers/scripts/otto/settings",
			"WRANGLER delete",
			`DELETE /workers/domains/${domain}`,
			"GET /workers/domains",
			`DELETE /access/apps/${made.app?.id}`,
			`DELETE /access/service_tokens/${made.serviceToken?.id}`,
		]);
		expect(fake.calls.find((call) => call.method === "WRANGLER")?.body).toEqual({ args: deleteArgs("otto") });
		expect(deleteArgs("otto")).toEqual(["delete", "--config", WRANGLER_CONFIG, "--name", "otto", "--force"]);
		expect(
			fake.calls.filter((c) => c.method !== "WRANGLER").every((c) => c.authorization === `Bearer ${apiToken}`),
		).toBe(true);
		expect(fake.workers.size + fake.domains.size + fake.apps.size + fake.tokens.size).toBe(0);
		expect(result.items.map((i) => [i.what.split(" ")[0], i.outcome])).toEqual([
			["Worker", "deleted"],
			["Custom", "deleted"],
			["Access", "deleted"],
			["Service", "deleted"],
		]);
		expect(existsSync(credentialsPath(home))).toBe(false);
		expect(existsSync(statePath(home))).toBe(false);
		expect(lines).toContain("Worker otto: deleted");
		expect(lines).toContain(`Custom domain ${hostname}: deleted`);
	});

	it("reports the custom domain gone when `wrangler delete` took it with the Worker", async () => {
		await runSetup();
		fake.deleteKeepsDomain = false;
		const result = await run();
		expect(result.ok).toBe(true);
		// Setup's record, noted before the Worker went, is already gone when teardown asks to delete it.
		expect(result.items[1]).toEqual({ what: `Custom domain ${hostname}`, outcome: "gone" });
		expect(fake.domains.size).toBe(0);
	});

	it("reports what is already gone, and carries on with the rest", async () => {
		const made = await runSetup();
		fake.workers.clear();
		fake.apps.clear();
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(result.items.map((i) => i.outcome)).toEqual(["gone", "deleted", "gone", "deleted"]);
		expect(lines).toContain(`Access app ${made.app?.name}: already gone`);
		expect(fake.tokens.size).toBe(0);
		expect(existsSync(credentialsPath(home))).toBe(false);
	});

	it("cleans up the original domain when the Worker name was reused before teardown", async () => {
		const made = await runSetup();
		const original = [...fake.domains.keys()][0];
		fake.workers.clear();
		fake.workerVars.set("otto", { OTTO_DEPLOY_ID: "replacement" });
		fake.workers.add("otto");
		fake.calls.length = 0;

		const result = await run();
		expect(result.ok).toBe(true);
		expect(made.worker?.domainIds).toEqual([original]);
		expect(fake.domains.size).toBe(0);
		expect(fake.apps.size).toBe(0);
		expect(fake.tokens.size).toBe(0);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.trail()).not.toContain("WRANGLER delete");
	});

	it("reports a failed deletion with Cloudflare's error, and finishes the job when run again", async () => {
		const made = await runSetup();
		fake.failing.set("DELETE /access/apps/:id", { status: 403, code: 10000, message: "Authentication error" });
		const first = await run();
		expect(first.ok).toBe(false);
		expect(first.items.find((i) => i.outcome === "failed")).toEqual({
			what: `Access app ${made.app?.name}`,
			outcome: "failed",
			error: `Cloudflare API DELETE /accounts/${accountId}/access/apps/${made.app?.id} failed (HTTP 403): [10000] Authentication error`,
		});
		// It carried on: the token went, and with it the credentials. The state keeps only the app.
		expect(fake.tokens.size).toBe(0);
		expect(existsSync(credentialsPath(home))).toBe(false);
		expect(readState(home)).toEqual({ accountId, hostname, ownerEmail, teamDomain: expect.any(String), app: made.app });

		fake.failing.clear();
		fake.calls.length = 0;
		lines = [];
		const again = await run();
		expect(again.ok).toBe(true);
		expect(fake.apps.size).toBe(0);
		expect(fake.trail()).toContain(`DELETE /access/apps/${made.app?.id}`);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(existsSync(statePath(home))).toBe(false);
	});

	it("leaves Access in place while the Worker may still serve the hostname", async () => {
		await runSetup();
		fake.failing.set("WRANGLER delete", { status: 0, code: 0, message: "" });
		const first = await run();
		expect(first.ok).toBe(false);
		expect(first.items.map((i) => i.outcome)).toEqual(["failed", "skipped", "skipped"]);
		expect(first.items[0]?.error).toBe("wrangler delete failed (exit 1)");
		expect(fake.apps.size).toBe(1);
		expect(fake.tokens.size).toBe(1);
		expect(existsSync(credentialsPath(home))).toBe(true);

		fake.failing.clear();
		const again = await run();
		expect(again.ok).toBe(true);
		expect(fake.workers.size + fake.domains.size + fake.apps.size + fake.tokens.size).toBe(0);
		expect(existsSync(credentialsPath(home))).toBe(false);
	});

	it("never deletes a Worker setup didn't deploy, even one with the deploy config's name", async () => {
		fake.failing.set("POST /access/apps", { status: 403, code: 10000, message: "Authentication error" });
		await expect(runSetup()).rejects.toThrow();
		expect(readState(home)?.worker).toBeUndefined();
		// Someone else's Worker, named as setup names its own, on a hostname that is theirs.
		fake.workers.add("otto");
		fake.domains.set("theirs", { id: "theirs", hostname, service: "otto", environment: "production", zone_id: "z" });
		fake.failing.clear();
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.trail().filter((c) => c.includes("workers") || c.startsWith("WRANGLER"))).toEqual([]);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.domains.has("theirs")).toBe(true);
		expect(fake.tokens.size).toBe(0);
	});

	it("records the Worker it found absent before deploying, so a deploy that stopped half-way is still torn down", async () => {
		// The deploy uploads the Worker, then fails (as when the custom domain can't be made).
		fake.failing.set("WRANGLER deploy", { status: 0, code: 0, message: "", after: true });
		await expect(runSetup()).rejects.toThrow();
		expect(fake.trail()).toContain("GET /workers/scripts/otto/settings");
		expect(readState(home)?.worker).toEqual({ name: "otto", deployId: expect.stringMatching(/^[0-9a-f]{32}$/) });
		expect(fake.workers.has("otto")).toBe(true);
		fake.failing.clear();
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.workers.size + fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("never deploys over, or tears down, a Worker the account already had when setup ran", async () => {
		// Someone else's Worker, named as Otto's deploy config names it, there before setup.
		fake.workers.add("otto");
		await expect(runSetup()).rejects.toThrow(/already has a Worker named otto that setup didn't deploy/);
		expect(fake.trail()).not.toContain("WRANGLER deploy");
		expect(readState(home)?.worker).toBeUndefined();
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.trail().filter((c) => c.includes("workers") || c.startsWith("WRANGLER"))).toEqual([]);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("keeps the Worker's name until its custom domain is gone, and finishes when run again", async () => {
		await runSetup();
		fake.failing.set("DELETE /workers/domains/:id", { status: 500, code: 10001, message: "Internal error" });
		const first = await run();
		expect(first.ok).toBe(false);
		expect(first.items.map((i) => i.outcome)).toEqual(["deleted", "failed", "skipped", "skipped"]);
		expect(readState(home)?.worker).toMatchObject({ name: "otto", deleted: true });
		expect(fake.domains.size).toBe(1);
		expect(fake.apps.size).toBe(1);

		fake.failing.clear();
		fake.calls.length = 0;
		const again = await run();
		expect(again.ok).toBe(true);
		expect(again.items.map((i) => i.outcome)).toEqual(["gone", "deleted", "deleted", "deleted"]);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(fake.workers.size + fake.domains.size + fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("never deletes a Worker that took the name after setup's deploy failed before uploading", async () => {
		fake.failing.set("WRANGLER deploy", { status: 0, code: 0, message: "" });
		await expect(runSetup()).rejects.toThrow();
		expect(readState(home)?.worker).toMatchObject({ name: "otto" });
		expect(fake.workers.size).toBe(0);
		fake.failing.clear();
		// Another deployment claims the free name since, on the same account, with no custom domain on the hostname.
		fake.workers.add("otto");
		fake.workerVars.set("otto", { OTTO_DEPLOY_ID: "someone-elses" });
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(fake.workers.has("otto")).toBe(true);
		expect(result.items[0]).toEqual({ what: "Worker otto", outcome: "gone" });
		expect(lines).toContain("Worker otto: already gone (a Worker of that name setup didn't deploy stays)");
		expect(fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("keeps Access, and the other Worker's domain, when a Worker that took the name serves the hostname", async () => {
		fake.failing.set("WRANGLER deploy", { status: 0, code: 0, message: "" });
		await expect(runSetup()).rejects.toThrow();
		fake.failing.clear();
		fake.workers.add("otto");
		fake.domains.set("theirs", { id: "theirs", hostname, service: "otto", environment: "production", zone_id: "z" });
		const result = await run();
		expect(result.ok).toBe(false);
		expect(result.items.map((i) => i.outcome)).toEqual(["gone", "failed", "skipped", "skipped"]);
		expect(fake.trail().filter((c) => c.startsWith("DELETE") || c === "WRANGLER delete")).toEqual([]);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.domains.has("theirs")).toBe(true);
		expect(fake.apps.size).toBe(1);
	});

	it("on a run again for the domain only, removes setup's domain record and never a Worker that took the name since", async () => {
		await runSetup();
		const [original] = [...fake.domains.keys()];
		fake.failing.set("DELETE /workers/domains/:id", { status: 500, code: 10001, message: "Internal error" });
		expect((await run()).ok).toBe(false);
		expect(fake.workers.size).toBe(0);
		expect(readState(home)?.worker).toMatchObject({ deleted: true, domainIds: [original] });
		fake.failing.clear();
		// A new Worker named "otto", deployed elsewhere (even with setup's old deploy ID: setup's is deleted).
		fake.workers.add("otto");
		fake.workerVars.set("otto", { OTTO_DEPLOY_ID: readState(home)?.worker?.deployId as string });
		fake.calls.length = 0;
		const again = await run();
		expect(again.ok).toBe(true);
		expect(fake.trail()).not.toContain("WRANGLER delete");
		expect(fake.trail()).toContain(`DELETE /workers/domains/${original}`);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.domains.size + fake.apps.size + fake.tokens.size).toBe(0);
		expect(existsSync(statePath(home))).toBe(false);
	});

	it("on that run again, keeps a domain record made for the Worker that took the name, and Access with it", async () => {
		await runSetup();
		const [original] = [...fake.domains.keys()];
		fake.failing.set("DELETE /workers/domains/:id", { status: 500, code: 10001, message: "Internal error" });
		expect((await run()).ok).toBe(false);
		fake.failing.clear();
		fake.workers.add("otto");
		fake.domains.set("theirs", { id: "theirs", hostname, service: "otto", environment: "production", zone_id: "z" });
		fake.calls.length = 0;
		const again = await run();
		expect(again.ok).toBe(false);
		expect(fake.trail().filter((c) => c.startsWith("DELETE") || c === "WRANGLER delete")).toEqual([
			`DELETE /workers/domains/${original}`,
		]);
		expect([...fake.domains.keys()]).toEqual(["theirs"]);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.apps.size).toBe(1);
		expect(fake.tokens.size).toBe(1);
		// Once the other Worker's record is gone, a run again finishes, still without touching that Worker.
		fake.domains.delete("theirs");
		const last = await run();
		expect(last.ok).toBe(true);
		expect(fake.workers.has("otto")).toBe(true);
		expect(fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("counts a Worker gone between its lookup and `wrangler delete` as gone, and carries on", async () => {
		await runSetup();
		const result = await run({
			wrangler: async (args) => {
				fake.workers.clear(); // someone else deleted it first
				throw new Error(`wrangler ${args[0]} failed (exit 1)`);
			},
		});
		expect(result.ok).toBe(true);
		expect(result.items[0]).toEqual({ what: "Worker otto", outcome: "gone" });
		expect(fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("still blocks Access cleanup when `wrangler delete` fails and the Worker is still there", async () => {
		await runSetup();
		const result = await run({
			wrangler: async () => {
				throw new Error("wrangler delete failed (exit 1)");
			},
		});
		expect(result.ok).toBe(false);
		expect(result.items.map((i) => i.outcome)).toEqual(["failed", "skipped", "skipped"]);
		expect(fake.apps.size).toBe(1);
		expect(fake.tokens.size).toBe(1);
	});

	it("touches neither of two tokens or apps named as setup's unrecorded one, and keeps it pending", async () => {
		await runSetup();
		const [token] = [...fake.tokens.values()];
		const [app] = [...fake.apps.values()];
		writePrivate(statePath(home), { accountId, hostname, pending: { serviceToken: token?.name, app: app?.name } });
		// Another of each with the same name, that setup didn't make.
		const twinToken = { ...(token as NonNullable<typeof token>), id: "other-token", client_id: "other.access" };
		fake.tokens.set(twinToken.id, twinToken);
		const twinApp = { ...(app as NonNullable<typeof app>), id: "other-app" };
		fake.apps.set(twinApp.id, twinApp);
		fake.calls.length = 0;
		const result = await run();
		expect(result.ok).toBe(false);
		expect(fake.trail().filter((c) => c.startsWith("DELETE"))).toEqual([]);
		expect(fake.tokens.size).toBe(2);
		expect(fake.apps.size).toBe(2);
		expect(result.items.map((i) => i.outcome)).toEqual(["gone", "failed", "failed"]);
		expect(result.items[1]?.error).toContain("can't tell which setup made");
		expect(readState(home)?.pending).toEqual({ serviceToken: token?.name, app: app?.name });
		expect(existsSync(credentialsPath(home))).toBe(true);
	});

	it("removes what an earlier setup asked for but never recorded, by its name", async () => {
		await runSetup();
		const state = readState(home);
		const [token] = [...fake.tokens.values()];
		const [app] = [...fake.apps.values()];
		writePrivate(statePath(home), {
			accountId,
			hostname,
			pending: { serviceToken: token?.name, app: app?.name },
		});
		expect(state?.serviceToken).toBeDefined();
		const result = await run();
		expect(result.ok).toBe(true);
		expect(fake.apps.size + fake.tokens.size).toBe(0);
	});

	it("does nothing without a state file", async () => {
		const result = await run();
		expect(result).toEqual({ items: [], ok: true });
		expect(fake.calls).toEqual([]);
		expect(lines[0]).toContain("Nothing to tear down");
	});

	it("lists what it will remove", async () => {
		await runSetup();
		const state = readState(home);
		expect(describeState(state as NonNullable<typeof state>)).toEqual([
			`the Worker otto and its custom domain ${hostname}`,
			`the Access app ${state?.app?.name}`,
			`the service token ${state?.serviceToken?.name}`,
		]);
		expect(readFileSync(statePath(home), "utf8")).not.toContain(apiToken);
	});
});
