// PROTOTYPE, throwaway. The bridge's terminal entry (the base bundle the TUI sandbox runs): Otto's Conversation as the
// bridge re-exposes it (`OttoView`), and a prompt. Enter sends, Ctrl-C (or `/q`) quits.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startTerminalRuntime, TuiScope } from "@earendil-works/chord/tui";
import * as v1 from "../app/v1.ts";

void startTerminalRuntime<v1.P>({
	modules: { "@otto/bridge/v1": v1 },
	render: (runtime) => {
		const { terminal, theme } = runtime;
		const scope = new TuiScope(runtime.host, () => draw());
		const view = scope.hold(v1.OttoView, {});
		const state = scope.watch(view.state);
		const servedBy = scope.watch(view.servedBy);
		const entries = scope.watch(view.entries);
		const running = scope.watch(view.running);
		let input = "";
		let note = "";
		const draw = (): void => {
			const lines = [
				theme.fg("accent", "Otto") +
					` · via the factory bridge · link ${state()?.kind ?? "?"} · DO ${servedBy() ?? "?"}` +
					(running() ? " · thinking…" : ""),
				"",
				...(entries() ?? []).map((e) => `${e.kind === "pi.user" ? "you " : "otto"}  ${e.text}`),
				"",
				note,
				`> ${input}`,
			];
			terminal.write(`\x1b[2J\x1b[H${lines.join("\r\n")}`);
		};
		terminal.onInput((data) => {
			if (data === "\x03" || (data === "\r" && input === "/q")) return runtime.exit(0);
			if (data === "\r") {
				const text = input;
				input = "";
				view.say({ text }, BACKGROUND_CONTEXT).then(
					(id) => ((note = `sent (${id})`), draw()),
					(error: Error) => ((note = `failed: ${error.message}`), draw()),
				);
			} else if (data === "\x7f") input = input.slice(0, -1);
			else input += data;
			draw();
		});
		draw();
	},
});
