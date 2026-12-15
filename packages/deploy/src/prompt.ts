// Asking the owner on the terminal, one readline for the whole run (so piped answers aren't lost between questions).
// A secret's typing isn't echoed.
import { createInterface, type Interface } from "node:readline/promises";
import { Writable } from "node:stream";

let muted = false;
let rl: Interface | undefined;
let ended = false;
const lines: string[] = [];
const waiting: Array<(line: string | undefined) => void> = [];

function reader(): Interface {
	if (rl) return rl;
	const output = new Writable({
		write(chunk, _encoding, done) {
			if (!muted) process.stderr.write(chunk);
			done();
		},
	});
	rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY === true });
	rl.on("line", (line) => {
		const next = waiting.shift();
		if (next) next(line);
		else lines.push(line);
	});
	rl.on("close", () => {
		ended = true;
		for (const next of waiting.splice(0)) next(undefined);
	});
	return rl;
}

/** One line from stdin, after `question` on stderr. Fails at the end of input. */
export async function ask(question: string, { hidden = false } = {}): Promise<string> {
	const input = reader();
	input.resume();
	process.stderr.write(`${question} `);
	muted = hidden;
	try {
		const line =
			lines.shift() ?? (ended ? undefined : await new Promise<string | undefined>((resolve) => waiting.push(resolve)));
		if (line === undefined) throw new Error(`no answer to "${question}" (end of input)`);
		return line;
	} finally {
		muted = false;
		if (hidden) process.stderr.write("\n");
		input.pause();
	}
}

export const askSecret = (question: string) => ask(question, { hidden: true });

/** Lets the process exit once no more questions come. */
export function closePrompt(): void {
	rl?.close();
}
