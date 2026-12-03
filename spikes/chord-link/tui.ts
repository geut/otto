// PROTOTYPE, throwaway. The owner's terminal client: Chord's TUI launcher against the bridge. Needs Node 26.5.1 or later
// (chord src/node/tui/sandbox.ts:120-124), and `npm run dev` plus `npm run bridge` running.
//   node tui.ts [http://127.0.0.1:8796]
import { startTerminal } from "@earendil-works/chord/tui/launcher";

const url = process.argv[2] ?? "http://127.0.0.1:8796";
const terminal = await startTerminal({
	url,
	credentials: { kind: "file", path: new URL("./.scratch/bridge-data/owner-token", import.meta.url).pathname },
});
process.exitCode = await terminal.exited;
process.stdin.destroy();
