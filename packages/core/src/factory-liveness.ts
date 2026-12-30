// Whether a Factory view can be taken for how the factory is now, and why not: `/factory` and the clients of
// `FactoryActivity` decide it alike, each on its own clock. No imports, so a browser takes it without the Harness.

/** How the factory can be reached now: whether a bridge is linked, and since when it reaches the factory, if it does. */
export type FactoryLink = { readonly linked: boolean; readonly since?: number };

/** What decides it: when the kept view was read and came (Otto's clock), and what became of the bridge since. */
export type LivenessInputs = {
	readonly link: FactoryLink;
	/** Whether the bridge has since tried to read a view and got none. */
	readonly viewFailed: boolean;
	/** The kept view; null when there is none. `everyMs`: how often the bridge reads one at least, if it said. */
	readonly view: { readonly at: number; readonly receivedAt: number; readonly everyMs?: number } | null;
};

/** Why the last view can't be taken for how the factory is now. `no_view_since`: it is reachable again, but no view came. */
export type StaleReason = "no_bridge" | "factory_unreachable" | "no_view_since" | "read_failed" | "too_old";
/** Why there is no view at all. `none_yet`: the factory is reachable, and the first one hasn't come. */
export type NoViewReason = "no_bridge" | "factory_unreachable" | "read_failed" | "none_yet";

export type Liveness =
	| { readonly state: "live"; readonly at: number }
	| { readonly state: "last_known"; readonly at: number; readonly why: StaleReason }
	| { readonly state: "no_data"; readonly why: NoViewReason };

/** How often the bridge reads a view at least, for a view that doesn't say. */
const DEFAULT_EVERY_MS = 5 * 60_000;

/** Why `view` can't be taken for how the factory is at `now`; undefined when it can. */
export function whyStale(
	view: NonNullable<LivenessInputs["view"]>,
	{ link: { linked, since }, viewFailed }: Omit<LivenessInputs, "view">,
	now: number,
): StaleReason | undefined {
	if (!linked) return "no_bridge";
	if (since === undefined) return "factory_unreachable";
	if (view.receivedAt < since) return "no_view_since";
	if (viewFailed) return "read_failed";
	if (now - view.at > 2 * (view.everyMs ?? DEFAULT_EVERY_MS)) return "too_old";
	return undefined;
}

/** Why there is no view. */
export function whyNoView({ link, viewFailed }: Omit<LivenessInputs, "view">): NoViewReason {
	if (!link.linked) return "no_bridge";
	if (link.since === undefined) return "factory_unreachable";
	return viewFailed ? "read_failed" : "none_yet";
}

/** Whether the kept view is live at `now`, only the last known (as of `at`), or there is none; and why. */
export function livenessOf(inputs: LivenessInputs, now: number): Liveness {
	const { view } = inputs;
	if (view === null) return { state: "no_data", why: whyNoView(inputs) };
	const why = whyStale(view, inputs, now);
	return why === undefined ? { state: "live", at: view.at } : { state: "last_known", at: view.at, why };
}
