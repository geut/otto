#!/usr/bin/env node
// `npm run teardown`: remove what setup made on Cloudflare, and the bridge's credentials.
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Cloudflare } from "./cloudflare.ts";
import { ask, askSecret, closePrompt } from "./prompt.ts";
import { readState, runWrangler, SetupError, statePath, WRANGLER_BIN } from "./setup.ts";
import { describeState, teardown } from "./teardown.ts";

const USAGE = `Usage: npm run teardown -- [--yes]

Removes what setup made, as recorded in its state file: the Worker (first, so the hostname stops serving), its custom
domain, the Access app and the service token, then the bridge's credentials file. Something already gone counts as
removed. If a deletion fails it says so and exits non-zero; run it again to finish the job. It never deletes the API
token or the Zero Trust org.

  --yes                    Don't ask before removing.

Environment:
  CLOUDFLARE_API_TOKEN     The API token (asked for, hidden, if unset). Used in memory only, never saved.
  OTTO_HOME                Where setup left its state and the bridge's credentials (default ~/.otto).
  OTTO_CLOUDFLARE_API_URL  The Cloudflare API's base URL (default https://api.cloudflare.com/client/v4).
  OTTO_WRANGLER            A script run with node in place of wrangler (default: the repository's wrangler).
`;

async function main(): Promise<number> {
	const { values } = parseArgs({
		options: { yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" } },
	});
	if (values.help) {
		process.stdout.write(USAGE);
		return 0;
	}
	const env = process.env;
	const home = env.OTTO_HOME || join(homedir(), ".otto");
	const log = (line: string) => process.stdout.write(`${line}\n`);

	const state = readState(home);
	if (!state) {
		log(`Nothing to tear down: no ${statePath(home)}.`);
		return 0;
	}
	log(`From ${statePath(home)}, on account ${state.accountId}, teardown removes:`);
	for (const line of describeState(state)) log(`  ${line}`);
	log("  and the bridge's credentials file.");
	if (!values.yes) {
		const reply = (await ask("Go ahead? [y/N]")).trim();
		if (!/^y(es)?$/i.test(reply)) {
			closePrompt();
			log("Nothing removed.");
			return 0;
		}
	}
	let apiToken = env.CLOUDFLARE_API_TOKEN?.trim().replace(/^Bearer\s+/i, "");
	while (!apiToken) apiToken = (await askSecret("Cloudflare API token (not saved):")).trim().replace(/^Bearer\s+/i, "");
	closePrompt();
	if (/\s/.test(apiToken)) throw new SetupError("The API token has spaces in it: paste only the token.");

	const { ok } = await teardown({
		home,
		cloudflare: new Cloudflare({ apiToken, accountId: state.accountId, baseUrl: env.OTTO_CLOUDFLARE_API_URL }),
		wrangler: runWrangler({
			bin: env.OTTO_WRANGLER || WRANGLER_BIN,
			env: { CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: state.accountId },
		}),
		log,
	});
	if (!ok) {
		process.stderr.write("teardown didn't finish: fix what failed, then run it again to remove the rest.\n");
		return 1;
	}
	log(`Done: nothing of Otto is left on account ${state.accountId}. The API token and the Zero Trust org stay.`);
	return 0;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`teardown stopped: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
