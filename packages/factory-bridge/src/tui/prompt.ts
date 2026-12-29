import type { ScreenLine, ScreenShow } from "./screen.ts";

/**
 * The TUI's prompt. Enter says the line to Otto, except its own commands: `/q` quits, and `/show [id]` shows the open
 * Needs you items in full (one, or all) in place of the Conversation; while it shows, an empty Enter turns the page,
 * and any line said goes back to the Conversation. Otto's reply to an `/audit` or `/factory` line, which can be taller
 * than the pane, shows in pages the same way once `onEntries` sees it.
 */
export function createPrompt(say: (text: string) => Promise<unknown>, draw: () => void, exit: () => void) {
	const failures: string[] = [];
	const state: { input: string; failures: string[]; show?: ScreenShow } = { input: "", failures };
	let pending = 0;
	/** The `/audit` or `/factory` line whose reply opens when it comes, unless the owner says or shows something else first. */
	let paged: { readonly text: string; readonly known: ReadonlySet<string> } | undefined;
	let entries: readonly ScreenLine[] = [];

	/** The Conversation's lines, as of now. */
	function onEntries(now: readonly ScreenLine[]): void {
		entries = now;
		if (paged === undefined) return;
		const { text, known } = paged;
		// Otto writes the line and its reply together, so the reply is the next entry.
		const at = now.findIndex((line) => line.who === "owner" && line.text === text && !known.has(line.id));
		const reply = at < 0 ? undefined : now[at + 1];
		if (reply?.who !== "otto") return;
		paged = undefined;
		state.show = { reply: reply.text, page: 0 };
	}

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
					paged = undefined;
					state.show = show[1] === undefined ? { page: 0 } : { id: show[1], page: 0 };
					continue;
				}
				if (text === "") {
					if (state.show !== undefined) state.show = { ...state.show, page: state.show.page + 1 };
					continue;
				}
				delete state.show;
				paged = /^\/(?:audit|factory)(\s|$)/.test(text)
					? { text, known: new Set(entries.map(({ id }) => id)) }
					: undefined;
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

	return { state, onInput, onEntries };
}
