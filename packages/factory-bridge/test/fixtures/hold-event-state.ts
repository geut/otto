// A process that takes the event state at argv[2], as `otto link` does, and says on stdout whether it got it: `owner`
// (then writes argv[3] as its revision and holds on until killed) or `refused`.
import { EventState } from "../../src/event-state.ts";

const [file, revision] = process.argv.slice(2);
let state: EventState;
try {
	state = new EventState(file ?? "");
} catch (error) {
	process.stdout.write(`refused ${(error as Error).message}\n`);
	process.exit(0);
}
state.handled(Number(revision));
process.stdout.write("owner\n");
setInterval(() => {}, 60_000);
