#!/usr/bin/env node
// `npm run setup`: deploy your own Otto on your hostname, behind Cloudflare Access.
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { credentialsPath } from "../../factory-bridge/src/config.ts";
import { Cloudflare } from "./cloudflare.ts";
import { ask, askSecret, closePrompt } from "./prompt.ts";
import { isEmail, parseHostname, runWrangler, SetupError, setup, statePath, WRANGLER_BIN } from "./setup.ts";
import { waitForHost } from "./wait.ts";

const USAGE = `Usage: npm run setup -- [--hostname <host>] [--email <owner email>] [--account-id <id>]

Creates the bridge's Access service token and an Access app for the hostname, then deploys Otto there (and only
there). Asks for whatever isn't given. Running it again reuses what it made.

Environment:
  CLOUDFLARE_API_TOKEN     The API token (asked for, hidden, if unset). Used in memory only, never saved.
  CLOUDFLARE_ACCOUNT_ID    The account (instead of --account-id).
  OTTO_HOME                Where the bridge's credentials and setup's state go (default ~/.otto).
  OTTO_CLOUDFLARE_API_URL  The Cloudflare API's base URL (default https://api.cloudflare.com/client/v4).
  OTTO_WRANGLER            A script run with node in place of wrangler (default: the repository's wrangler).
  OTTO_SETUP_WAIT_SECONDS  How long to wait for the hostname to answer after deploying (default 120; 0 skips).
`;

async function main(): Promise<number> {
	const { values } = parseArgs({
		options: {
			hostname: { type: "string" },
			email: { type: "string" },
			"account-id": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		process.stdout.write(USAGE);
		return 0;
	}
	const env = process.env;
	const home = env.OTTO_HOME || join(homedir(), ".otto");

	let hostname = values.hostname === undefined ? undefined : parseHostname(values.hostname);
	if (values.hostname !== undefined && !hostname)
		throw new SetupError(`--hostname ${values.hostname} isn't a hostname`);
	while (!hostname) {
		hostname = parseHostname(await ask("Hostname for Otto (a new name on a domain of yours, e.g. otto.example.com):"));
		if (!hostname) process.stderr.write("  A hostname like otto.example.com: no https://, no path.\n");
	}
	let ownerEmail = values.email?.trim();
	if (ownerEmail !== undefined && !isEmail(ownerEmail)) throw new SetupError(`--email ${ownerEmail} isn't an email`);
	while (!ownerEmail) {
		const typed = (await ask("Your email (the one you'll log in to Access with):")).trim();
		if (isEmail(typed)) ownerEmail = typed;
		else process.stderr.write("  Type the email you'll log in with.\n");
	}
	let accountId = values["account-id"]?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim();
	while (!accountId) accountId = (await ask("Cloudflare account ID:")).trim();
	let apiToken = env.CLOUDFLARE_API_TOKEN?.trim().replace(/^Bearer\s+/i, "");
	while (!apiToken) apiToken = (await askSecret("Cloudflare API token (not saved):")).trim().replace(/^Bearer\s+/i, "");
	closePrompt();
	if (/\s/.test(apiToken)) throw new SetupError("The API token has spaces in it: paste only the token.");

	const log = (line: string) => process.stdout.write(`${line}\n`);
	await setup({
		hostname,
		ownerEmail,
		accountId,
		home,
		cloudflare: new Cloudflare({ apiToken, accountId, baseUrl: env.OTTO_CLOUDFLARE_API_URL }),
		// wrangler gets the API token in its environment only, as it reads it.
		wrangler: runWrangler({
			bin: env.OTTO_WRANGLER || WRANGLER_BIN,
			env: { CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: accountId },
		}),
		log,
	});

	const wait = Number(env.OTTO_SETUP_WAIT_SECONDS ?? 120);
	if (wait > 0) {
		log(`Waiting up to ${wait} s for https://${hostname}'s DNS and certificate…`);
		log(
			(await waitForHost(hostname, wait * 1000))
				? "  It answers, through Access."
				: "  Not answering yet; give it a few minutes.",
		);
	}

	log("");
	log(`Otto is at https://${hostname}, behind Access.`);
	log(`  The bridge's credentials: ${credentialsPath(home)} (mode 0600, holds the service token's secret).`);
	log(`  What teardown needs: ${statePath(home)} (IDs only).`);
	log("Next:");
	log("  # Otto's model key. By default (anthropic/claude-sonnet-5-5), Anthropic's:");
	log("  npx wrangler secret put ANTHROPIC_API_KEY -c packages/host-cloudflare/wrangler.jsonc");
	log('  # Or, to use OpenAI, its key. Then select it: set "OTTO_MODEL": "openai/gpt-6.2-sol" in');
	log("  # packages/host-cloudflare/wrangler.jsonc and run setup again.");
	log("  npx wrangler secret put OPENAI_API_KEY -c packages/host-cloudflare/wrangler.jsonc");
	log(`  ${env.OTTO_HOME ? `OTTO_HOME=${home} ` : ""}npm run otto -- link   # link this factory to Otto`);
	return 0;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`setup stopped: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
