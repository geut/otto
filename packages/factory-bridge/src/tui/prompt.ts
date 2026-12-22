import type { ScreenShow } from "./screen.ts";

/**
 * The TUI's prompt. Enter says the line to Otto, except its own commands: `/q` quits, and `/show [id]` shows the open
 * Needs you items in full (one, or all) in place of the Conversation; while it shows, an empty Enter turns the page,
 * and any line said goes back to the Conversation.
 */
export function createPrompt(say: (text: string) => Promise<unknown>, draw: () => void, exit: () => void) {
	const failures: string[] = [];
	const state: { input: string; failures: string[]; show?: ScreenShow } = { input: "", failures };
	let pending = 0;

	function onInput(data: string): void {
		if (data.startsWith("\x1b")) return;
		for (const key of data) {
			if (key === "\x03" || key === "\x04") {
				exit();
				return;
			}
			if (key === "\r" || key === "\n") {
				const text = state.input.trim();
				state.input = "";
				if (text === "/q") {
					exit();
					return;
				}
				const show = /^\/show(?:\s+(\S+))?\s*$/.exec(text);
				if (show !== null) {
					state.show = show[1] === undefined ? { page: 0 } : { id: show[1], page: 0 };
					continue;
				}
				if (text === "") {
					if (state.show !== undefined) state.show = { ...state.show, page: state.show.page + 1 };
					continue;
				}
				delete state.show;
				if (pending === 0) failures.length = 0;
				pending++;
				void say(text).then(
					() => {
						pending--;
					},
					(error: unknown) => {
						pending--;
						failures.push(`Say failed: "${text}": ${error instanceof Error ? error.message : String(error)}`);
						draw();
					},
				);
			} else if (key === "\x7f" || key === "\b") state.input = state.input.slice(0, -1);
			else if (key >= " ") state.input += key;
		}
		draw();
	}

	return { state, onInput };
}
