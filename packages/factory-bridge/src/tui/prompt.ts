export function createPrompt(say: (text: string) => Promise<unknown>, draw: () => void, exit: () => void) {
	const failures: string[] = [];
	const state = { input: "", failures };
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
				if (text === "") continue;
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
