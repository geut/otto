// The bridge's facade: `OttoView` serves the bridge's own copy of Otto's Conversation (kept from the Chord link it dialed
// to the object) and whether Otto can be reached now. Served from the bridge, it stays live while the link is down, so
// the TUI reads `reach` instead of taking the last values for live ones.
import { defineFacet, OttoView } from "@otto/factory-bridge/v1";
import { otto } from "@otto/factory-bridge/v1/server";

export default defineFacet((host) => {
	host.serve(
		OttoView,
		(_params, _principal, self) => {
			const view = self.follow(otto.view);
			return {
				entries: self.derive([view], ([v]) => v.entries),
				answering: self.derive([view], ([v]) => v.answering),
				answer: self.derive([view], ([v]) => v.answer),
				needsYou: self.derive([view], ([v]) => v.needsYou),
				runningTools: self.derive([view], ([v]) => v.runningTools),
				reach: self.derive([view], ([v]) => v.reach),
				name: self.derive([view], ([v]) => v.name),
				say: ({ text, waitForAnswer }, ctx) => otto.say(text, waitForAnswer ?? false, ctx),
			};
			// A TUI bundle built before `needsYou`, `runningTools` or `name` still binds: an added member needs no mapping.
		},
		{ accepts: { 1: {}, 2: {}, 3: {} } },
	);
});
