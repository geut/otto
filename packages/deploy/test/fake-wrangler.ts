// A stand-in for `wrangler`, run by setup and teardown with node in its place (OTTO_WRANGLER). It reports its
// arguments, and whether it got the API token and account in its environment, to the fake Cloudflare API at
// FAKE_WRANGLER_REPORT, which plays what the command does on the account (deploy, delete) and says whether it worked.
// It exits 1 when the fake says it failed, or with FAKE_WRANGLER_EXIT (0 by default).
const args = process.argv.slice(2);
const response = await fetch(process.env.FAKE_WRANGLER_REPORT as string, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({
		args,
		apiToken: process.env.CLOUDFLARE_API_TOKEN ?? null,
		accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? null,
	}),
});
process.stdout.write(`fake wrangler ${args[0]}\n`);
if (!response.ok) process.stderr.write(`✘ [ERROR] fake wrangler ${args[0]} failed\n`);
process.exitCode = response.ok ? Number(process.env.FAKE_WRANGLER_EXIT ?? 0) : 1;
