// The e2e project's `globalSetup` (`vitest.config.ts`): builds the phone app once per run, before any test file starts.
// A build that fails throws here, which stops the run.
import { execFileSync } from "node:child_process";
import { root } from "./processes.ts";

export default function setup() {
	execFileSync("npm", ["run", "build", "-w", "@otto/phone"], { cwd: root, stdio: "inherit" });
}
