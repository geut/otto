import { parseModelRef } from "@otto/core";
import type { Env } from "./object.ts";

export { OttoObject } from "./object.ts";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname !== "/bridge") return new Response("Not found\n", { status: 404 });
		try {
			parseModelRef(env.OTTO_MODEL);
		} catch (error) {
			return new Response(`OTTO_MODEL: ${error instanceof Error ? error.message : String(error)}\n`, { status: 500 });
		}
		// Each owner hosts their own Otto: one object per deployment.
		return env.OTTO.get(env.OTTO.idFromName("otto")).fetch(request);
	},
} satisfies ExportedHandler<Env>;
