import { parseModelRef } from "@otto/core";
import { authorize, withCaller } from "./access.ts";
import type { Env } from "./object.ts";

export { OttoObject } from "./object.ts";

export default {
	async fetch(request, env) {
		// Every request, before anything else: nothing reaches the object without a verified Access login.
		const who = await authorize(request, env);
		if (!who.ok) return new Response(`${who.message}\n`, { status: who.status });
		const url = new URL(request.url);
		if (url.pathname !== "/bridge") return new Response("Not found\n", { status: 404 });
		if (who.caller.role !== "bridge") return new Response("Only the bridge links at /bridge\n", { status: 403 });
		try {
			parseModelRef(env.OTTO_MODEL);
		} catch (error) {
			return new Response(`OTTO_MODEL: ${error instanceof Error ? error.message : String(error)}\n`, { status: 500 });
		}
		// Each owner hosts their own Otto: one object per deployment.
		return env.OTTO.get(env.OTTO.idFromName("otto")).fetch(withCaller(request, who.caller));
	},
} satisfies ExportedHandler<Env>;
