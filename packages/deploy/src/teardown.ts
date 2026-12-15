// Teardown: removes what setup made, from setup's state file. The Worker first, so the hostname stops serving before
// Access goes; then its custom domain if `wrangler delete` left it; then the Access app; then the service token, and
// with it the bridge's credentials file. Something already gone counts as removed. What is removed leaves the state
// file as it goes, so a run that stopped on a failure can be run again to finish the job.
import { rmSync, unlinkSync } from "node:fs";
import { credentialsPath } from "../../factory-bridge/src/config.ts";
import type { Cloudflare } from "./cloudflare.ts";
import { DEPLOY_ID_VAR, readState, type State, statePath, WRANGLER_CONFIG, writePrivate } from "./setup.ts";

export type Outcome = "deleted" | "gone" | "failed" | "skipped";
export type Item = { what: string; outcome: Outcome; error?: string };

export type TeardownOptions = {
	/** The bridge's home (`OTTO_HOME`), where setup left its state file and the credentials file. */
	home: string;
	/** A client for the account in the state file. */
	cloudflare: Cloudflare;
	/** Runs `wrangler` with these arguments; resolves when it exits 0, rejects otherwise. */
	wrangler: (args: string[]) => Promise<void>;
	log: (line: string) => void;
};

export type TeardownResult = { items: Item[]; ok: boolean };

/** `wrangler delete` for the Worker by name, without its question (teardown asked already). */
export const deleteArgs = (name: string, config = WRANGLER_CONFIG) => [
	"delete",
	"--config",
	config,
	"--name",
	name,
	"--force",
];

/** Setup asked for one and never recorded which: with more than one by that name, teardown can't tell, so touches none. */
const ambiguous = (found: readonly { id: string }[], what: string, name: string) =>
	`there are ${found.length} ${what} named ${name} (${found.map((f) => f.id).join(", ")}) and teardown can't tell which setup made; delete the extra ones, then run teardown again`;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What teardown would remove, one line each, for the owner to confirm. */
export function describeState(state: State): string[] {
	const lines = state.worker ? [`the Worker ${state.worker.name} and its custom domain ${state.hostname}`] : [];
	if (state.app || state.pending?.app) lines.push(`the Access app ${state.app?.name ?? state.pending?.app}`);
	if (state.serviceToken || state.pending?.serviceToken)
		lines.push(`the service token ${state.serviceToken?.name ?? state.pending?.serviceToken}`);
	return lines;
}

/** Runs teardown. Never throws for a Cloudflare failure: each item is reported, and `ok` is false if any failed. */
export async function teardown({ home, cloudflare, wrangler, log }: TeardownOptions): Promise<TeardownResult> {
	const items: Item[] = [];
	const report = (what: string, outcome: Outcome, error?: string, note?: string) => {
		items.push(error === undefined ? { what, outcome } : { what, outcome, error });
		const said = { deleted: "deleted", gone: "already gone", failed: "failed", skipped: "skipped" }[outcome];
		log(`${what}: ${note ?? said}${error === undefined ? "" : `: ${error}`}`);
	};
	const state = readState(home);
	if (!state) {
		log(`Nothing to tear down: no ${statePath(home)}.`);
		return { items, ok: true };
	}
	const save = () => writePrivate(statePath(home), state);

	// 1. The Worker, so the hostname stops serving: only the one setup recorded, and only while the Worker of that name
	// carries this setup's deploy ID. With none recorded, setup never deployed; a Worker of that name without the ID is
	// someone else's (the name was free when setup checked, and taken since), and stays.
	const worker = state.worker;
	let workerDown = true;
	let foreign = false;
	/** Before the Worker goes, the custom-domain records on the hostname that serve it, by ID: setup's own. */
	const recordDomains = async (name: string) => {
		if (worker?.domainIds) return;
		const domains = (await cloudflare.workerDomains(state.hostname)).filter(
			(d) => d.hostname === state.hostname && d.service === name,
		);
		if (worker) worker.domainIds = domains.map((d) => d.id);
		save();
	};
	if (!worker) {
		report("Worker", "gone", undefined, "setup never deployed one");
	} else if (worker.deleted) {
		// A run before deleted it and recorded its domains, then stopped at one: nothing here authorizes deleting a
		// Worker again.
		report(`Worker ${worker.name}`, "gone");
	} else {
		const what = `Worker ${worker.name}`;
		const ours = async () => {
			const vars = await cloudflare.workerVars(worker.name);
			foreign = vars !== undefined && (!worker.deployId || vars[DEPLOY_ID_VAR] !== worker.deployId);
			return vars !== undefined && !foreign;
		};
		try {
			if (await ours()) {
				await recordDomains(worker.name);
				try {
					await wrangler(deleteArgs(worker.name));
					report(what, "deleted");
				} catch (error) {
					// Gone between the lookup and the delete counts as gone, once the account says so.
					if (await ours()) throw error;
					report(what, "gone");
				}
			} else {
				// No Worker of that name: a domain still serving the name is setup's, left behind.
				if (!foreign) await recordDomains(worker.name);
				report(
					what,
					"gone",
					undefined,
					foreign ? "already gone (a Worker of that name setup didn't deploy stays)" : undefined,
				);
			}
			worker.deleted = true;
			save();
		} catch (error) {
			workerDown = false;
			report(what, "failed", message(error));
		}
	}

	// 2. Its custom domain, if `wrangler delete` left the record behind: the records setup's Worker had, by the IDs
	// recorded before it went, so a run again removes those same records even if a Worker has taken the name since. Any
	// other record on the hostname serving that name is the other Worker's: it stays, and so does Access, since the
	// hostname is still served.
	if (worker && workerDown) {
		const what = `Custom domain ${state.hostname}`;
		try {
			const ids = worker.domainIds ?? [];
			for (const id of ids) {
				report(what, await cloudflare.deleteWorkerDomain(id));
				worker.domainIds = (worker.domainIds ?? []).filter((left) => left !== id);
				save();
			}
			const others = (await cloudflare.workerDomains(state.hostname)).filter(
				(d) => d.hostname === state.hostname && d.service === worker.name && !ids.includes(d.id),
			);
			if (others.length > 0) {
				workerDown = false;
				report(what, "failed", `it serves a Worker named ${worker.name} that setup didn't deploy; remove it yourself`);
			} else {
				if (ids.length === 0) report(what, "gone");
				delete state.worker;
				save();
			}
		} catch (error) {
			workerDown = false;
			report(what, "failed", message(error));
		}
	}

	// Access stays while the Worker may still serve the hostname: never Otto on the internet without it.
	if (!workerDown) {
		if (state.app || state.pending?.app) report("Access app", "skipped", "the Worker isn't removed yet");
		if (state.serviceToken || state.pending?.serviceToken)
			report("Service token", "skipped", "the Worker isn't removed yet");
		return { items, ok: false };
	}

	// 3. The Access app: the one recorded, or one an earlier setup asked for by name and never recorded.
	if (state.app) {
		const what = `Access app ${state.app.name}`;
		try {
			report(what, await cloudflare.deleteApp(state.app.id));
			delete state.app;
			save();
		} catch (error) {
			report(what, "failed", message(error));
		}
	}
	if (state.pending?.app) {
		const name = state.pending.app;
		const what = `Access app ${name}`;
		try {
			const found = (await cloudflare.apps(state.hostname)).filter((a) => a.name === name);
			if (found.length > 1) report(what, "failed", ambiguous(found, "Access apps", name));
			else {
				report(what, found[0] ? await cloudflare.deleteApp(found[0].id) : "gone");
				delete state.pending.app;
				save();
			}
		} catch (error) {
			report(what, "failed", message(error));
		}
	}

	// 4. The service token, the same way; once it's gone, the secret in the credentials file is worth nothing.
	if (state.serviceToken) {
		const what = `Service token ${state.serviceToken.name}`;
		try {
			report(what, await cloudflare.deleteServiceToken(state.serviceToken.id));
			delete state.serviceToken;
			save();
		} catch (error) {
			report(what, "failed", message(error));
		}
	}
	if (state.pending?.serviceToken) {
		const name = state.pending.serviceToken;
		const what = `Service token ${name}`;
		try {
			const found = await cloudflare.serviceTokens(name);
			if (found.length > 1) report(what, "failed", ambiguous(found, "service tokens", name));
			else {
				report(what, found[0] ? await cloudflare.deleteServiceToken(found[0].id) : "gone");
				delete state.pending.serviceToken;
				save();
			}
		} catch (error) {
			report(what, "failed", message(error));
		}
	}

	const ok = items.every((item) => item.outcome !== "failed" && item.outcome !== "skipped");
	if (!state.serviceToken && !state.pending?.serviceToken) removeCredentials(home, log);
	if (ok) rmSync(statePath(home), { force: true });
	return { items, ok };
}

function removeCredentials(home: string, log: (line: string) => void) {
	try {
		unlinkSync(credentialsPath(home));
		log(`Removed the bridge's credentials, ${credentialsPath(home)}.`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}
