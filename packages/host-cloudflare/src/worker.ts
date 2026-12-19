import { parseDailyBudget, parseModelRef } from "@otto/core";
import { authorize, withCaller } from "./access.ts";
import type { Env } from "./object.ts";

export { OttoObject } from "./object.ts";

export default {
	async fetch(request, env) {
		// Every request, before anything else: nothing reaches the object without a verified Access login.
		const who = await authorize(request, env);
		if (!who.ok) return new Response(`${who.message}\n`, { status: who.status });
		const url = new URL(request.url);
		// `/bridge`: the bridge's always-on link. `/chord`: a Chord link to Otto's Conversation, which `otto tui` opens next
		// to the bridge while it runs. Both take the bridge's service token only (the owner's login has no route yet: #15).
		if (url.pathname !== "/bridge" && url.pathname !== "/chord") return new Response("Not found\n", { status: 404 });
		if (who.caller.role !== "bridge") {
			return new Response(`Only the bridge links at ${url.pathname}\n`, { status: 403 });
		}
		try {
			parseModelRef(env.OTTO_MODEL);
		} catch (error) {
			return new Response(`OTTO_MODEL: ${error instanceof Error ? error.message : String(error)}\n`, { status: 500 });
		}
		try {
			parseDailyBudget(env.OTTO_DAILY_BUDGET_TOKENS);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return new Response(`OTTO_DAILY_BUDGET_TOKENS: ${message}\n`, { status: 500 });
		}
		// Each owner hosts their own Otto: one object per deployment.
		return env.OTTO.get(env.OTTO.idFromName("otto")).fetch(withCaller(request, who.caller));
	},
} satisfies ExportedHandler<Env>;
