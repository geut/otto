// Otto's host for the end-to-end test: the real object and Worker, with a scripted model and one debug route.
import type { Models } from "@earendil-works/pi-ai";
import { echoModels } from "@otto/core/testing";
import { type Env, OttoObject } from "../src/object.ts";
import worker from "../src/worker.ts";

export class TestOtto extends OttoObject {
	/** Changes whenever the object starts again: after eviction, or after hibernating. */
	readonly instance = crypto.randomUUID().slice(0, 8);

	protected override async models(): Promise<Models> {
		return echoModels({ slowMs: 4_000 });
	}

	/** What the test checks. Asking wakes the object, so a test asks only once it has waited. */
	async debug() {
		return {
			instance: this.instance,
			alarm: await this.ctx.storage.getAlarm(),
			bridges: this.ctx.getWebSockets("bridge").length,
		};
	}
}

export default {
	async fetch(request, env) {
		if (new URL(request.url).pathname === "/debug") {
			const otto = env.OTTO.get(env.OTTO.idFromName("otto")) as unknown as DurableObjectStub<TestOtto>;
			return Response.json(await otto.debug());
		}
		return worker.fetch(request, env);
	},
} satisfies ExportedHandler<Env>;
