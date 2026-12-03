// PROTOTYPE, throwaway. The bridge's facade: `OttoView` on the bridge re-exposes the Durable Object's `Conversation`,
// which the bridge holds over its parent link (the link it dialed to the object). A TUI on the laptop holds this.
import { Conversation, constant, defineFacet, OttoView } from "@otto/bridge/v1";

export default defineFacet((host) => {
	host.serve(OttoView, (_params, _principal, self) => {
		const otto = self.get(Conversation, {});
		return {
			factory: constant("factory-1"),
			servedBy: otto.servedBy,
			entries: otto.entries,
			running: otto.running,
			say: (args, ctx) => otto.say(args, ctx),
			slow: (args, ctx) => otto.slow(args, ctx),
		};
	});
});
