import { parseDailyBudget, parseModelRef } from "@otto/core";
import { accessConfig, authorize, withCaller } from "./access.ts";
import type { Env } from "./object.ts";
import { appResponse, route } from "./routes.ts";

export { OttoObject } from "./object.ts";

export default {
	async fetch(request, env) {
		// Every request, before anything else: nothing reaches the object, and no file of the app is served, without a
		// verified Access login. The app's files are Worker assets that run the Worker first (`run_worker_first`).
		const who = await authorize(request, env);
		if (!who.ok) return new Response(`${who.message}\n`, { status: who.status });
		const url = new URL(request.url);
		// `/bridge`: the bridge's always-on link. `/chord`: a Chord link to Otto's Conversation, which `otto tui` opens with
		// the bridge's token and the phone app with the owner's login, from Otto's own origin only. The app's files: the
		// owner's only.
		const local = "local" in accessConfig(env);
		const to = route({ url, method: request.method, origin: request.headers.get("Origin") }, who.caller.role, local);
		if (to.to === "refuse") return new Response(`${to.message}\n`, { status: to.status });
		if (to.to === "app") {
			if (env.ASSETS === undefined) return new Response("The phone app isn't built\n", { status: 500 });
			return appResponse(await env.ASSETS.fetch(request), url);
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
