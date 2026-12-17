// The Node `otto tui` needs: Chord's TUI launcher runs its sandbox on Node 26.5.1 or later. Checked before anything
// starts, with the launcher's own check, so the two never disagree.
import { requireSandboxNode } from "@earendil-works/chord/tui/launcher";

export const TUI_NODE = "26.5.1";

/** Throws a message for the owner unless `version` (this Node by default) can run the TUI. */
export function ensureTuiNode(version: string = process.versions.node): void {
	try {
		requireSandboxNode(version);
	} catch {
		throw new Error(
			`otto tui needs Node ${TUI_NODE} or later for Chord's terminal client; this is Node ${version}. ` +
				"Run it with a newer Node (https://nodejs.org); otto link, say and status keep working on this one.",
		);
	}
}
