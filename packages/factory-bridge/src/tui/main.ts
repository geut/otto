// The bridge's terminal entry (the base bundle Chord's TUI sandbox runs): Otto's Conversation as the bridge re-exposes
// it (`OttoView`), whether Otto can be reached, the answer as it streams in, the output of the tool Otto is running, the open Needs you items, and a prompt. Enter says the line;
// `/show [id]` shows the open Needs you items in full, and the reply to `/audit` or `/factory` opens in pages the same way; Ctrl-C, Ctrl-D or `/q` quits. A line that fails, or whose answer a drop cuts off, shows as failed.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startTerminalRuntime, TuiScope } from "@earendil-works/chord/tui";
import { createPrompt } from "./prompt.ts";
import { screen } from "./screen.ts";
import * as v1 from "./v1.ts";

void startTerminalRuntime<v1.BridgePrincipal>({
	modules: { "@otto/factory-bridge/v1": v1 },
	render: (runtime) => {
		const { terminal, theme } = runtime;
		const scope = new TuiScope(runtime.host, () => draw());
		const view = scope.hold(v1.OttoView, {});
		const state = scope.watch(view.state);
		const entries = scope.watch(view.entries);
		const answering = scope.watch(view.answering);
		const answer = scope.watch(view.answer);
		const reach = scope.watch(view.reach);
		const needsYou = scope.watch(view.needsYou);
		const runningTools = scope.watch(view.runningTools);
		const name = scope.watch(view.name);
		const prompt = createPrompt(
			(text) => view.say({ text, waitForAnswer: true }, BACKGROUND_CONTEXT),
			() => draw(),
			() => runtime.exit(0),
		);
		const draw = (): void => {
			prompt.onEntries(entries() ?? []);
			const lines = screen(
				{
					live: state()?.kind === "live",
					entries: entries() ?? [],
					answering: answering() ?? false,
					answer: answer() ?? "",
					needsYou: needsYou() ?? [],
					runningTools: runningTools() ?? [],
					reach: reach(),
					name: name(),
					...prompt.state,
				},
				{
					columns: terminal.columns,
					rows: terminal.rows,
					accent: (text) => theme.fg("accent", text),
					muted: (text) => theme.fg("muted", text),
				},
			);
			terminal.write(`\x1b[2J\x1b[H${lines.join("\r\n")}`);
		};
		terminal.onInput(prompt.onInput);
		terminal.onResize(() => draw());
		theme.onChange(draw);
		draw();
	},
});
