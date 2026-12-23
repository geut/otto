# Speeding up the e2e tests

Research for [#43](https://github.com/geut/otto/issues/43), measured locally on 2026-12-23.

**Recommendation: build the phone app once per run, then run the e2e files on 4 workers.** Locally this took
`npm run test:e2e` from about 780 s to about 209 s, with 199 of 199 tests passing in all six runs. Nothing here was
measured on CI.

## Baseline

`npm run test:e2e` at `e43f658` (`main`): 24 files, 199 tests, one file at a time. #41's `linear.e2e.test.ts` is not
included, so these numbers don't describe the same workload as the #41 CI run quoted in the ticket.

| | Run 1 | Run 2 |
|---|---|---|
| Wall clock | 784.8 s | 774.9 s |
| Result | 199 passed | 199 passed |

Environment: Docker sandbox on Apple silicon, linux-arm64 (kernel 7.0.14, Ubuntu 26.04.1), 8 CPUs, 8 GB RAM, no swap;
Node 24.22.3, vitest 5.1.2, wrangler 4.170.0, workerd 1.20261129.1, Playwright 1.66.1 with Chromium 161.0.8219.4.

```sh
git checkout e43f658
npm ci
sudo npx playwright install --with-deps chromium   # if Chromium is missing or doesn't launch
rm -rf node_modules/.vite/vitest                   # no cached durations, as on a fresh CI checkout
time WRANGLER_SEND_METRICS=false npm run test:e2e
```

Every run in this report started without vitest's duration cache, because the cache changes the order of the files.
The timed runs carried the timestamps in the [appendix](#appendix-prototype) and also wrote a JSON report.

### Where the time goes

The rows don't overlap, and they add up to the wall clock.

| | Run 1 | Run 2 | Share (run 1) |
|---|---|---|---|
| Phone app builds, 45 | 14.5 s | 13.9 s | 2% |
| Wrangler startup without the build, 45 | 68.6 s | 64.7 s | 9% |
| Hibernation waits, 10 × `sleep(20_000)` | 200.1 s | 200.1 s | 25% |
| Other fixed sleeps of 300 ms or more, 33 | 54.0 s | 54.1 s | 7% |
| Remaining test work | 447.6 s | 442.1 s | 57% |

- **Builds** run from wrangler's `[custom build] Running` line to its next output after the build. This is accurate to
  within the delay of reading the output.
- **Wrangler startup** runs from spawn to `Ready on`, minus the build.
- **Remaining test work** is computed: the wall clock minus the other rows. It holds the assertions, CLI child processes,
  Chromium, polling, scripted 4 s answers, real timeouts and login expiries, and about 9 s of vitest and npm overhead.
  It also holds three fixed waits in `factory-bridge` (6.3 s by their source) that don't use the shared `sleep`.
- **No time counts twice.** `breakdown.mjs` in the [appendix](#appendix-prototype) gives each slice of time to one row.
  One traced sleep is left out of the sleeps: the 2 s timeout in `otto`'s "answers the close handshake itself", which
  loses its `Promise.race`. The test doesn't wait for it, and it was still pending when the next hibernation wait began
  (by 232 ms and 184 ms). The time it spans before that wait is remaining test work.

The slowest files, in seconds (run 1, hooks included):

| File | Total | Wrangler starts | Hibernation waits | Other fixed sleeps |
|---|---|---|---|---|
| `otto` | 94.0 | 4 | 60.0 | 4.6 |
| `access` | 91.0 | 2 | 20.0 | 5.1 |
| `parked` | 64.4 | 2 | 0 | 3.5 |
| `routine` | 57.4 | 1 | 20.0 | 17.5 |
| `digest` | 55.4 | 3 | 20.0 | 3.5 |
| `notion` | 54.9 | 4 | 0 | 0 |
| `factory` | 52.0 | 2 | 20.0 | 1.0 |
| `needs-you` | 52.0 | 2 | 20.0 | 1.0 |
| `github` | 43.0 | 6 | 0 | 0 |

The suite mostly waits: the 1-minute load average was about 1 on 8 CPUs at the end of both baseline runs.

## Experiments

All of these ran the full suite on the same machine and revision. "Build once" means a vitest `globalSetup` builds the
phone app, and the test Wrangler config has no `build` command.

| Setup | Runs | Wall clock | Against baseline mean (780 s) | Failures |
|---|---|---|---|---|
| Baseline | 2 | 785, 775 s | | 0 |
| Build once, 1 file at a time | 1 | 757 s | −3% | 0 |
| Build once, 2 workers | 1 | 384 s | −51% | 0 |
| **Build once, 4 workers** | 3 | 209, 207, 210 s | **−73%** | 0 |
| **Build once, 4 workers, pinned to 4 CPUs** | 3 | 211, 212, 210 s | **−73%** | 0 |
| Build once, 8 workers | 1 | 122 s | −84% | 0 |
| 4 workers, still building on every start | 1 | 190 s, invalid | | 2 files; 32 tests didn't pass |

- **Building once saves little by itself, but parallel files need it.** Each start deletes and rewrites the shared
  `packages/phone/dist`. With 4 workers, two starts failed that way (`ENOTEMPTY` on `dist`, then `ENOENT` copying
  `icon.svg`), which took down `factory` and `relogin`.
- **Four CPUs are enough for 4 workers.** Pinning the run with `taskset -c 0-3` cost 1–2 s.
- **Contention starts to show at 8 workers.** Mean Wrangler startup rose from 1.4 s (serial, build once) to 2.6 s, against
  1.6–1.7 s with 4 workers (1.8–1.9 s pinned). The sum of the file times rose 13% over 4 workers. This was a single run.
- **Memory:** in the pinned runs, available memory fell from about 7.3 GB to a low of 3.5 GB, so the suite used under
  4 GB. The 8-worker run wasn't sampled.
- **Ports:** the eight passing parallel runs made 360 Wrangler starts with no port collision.

### Hibernation probe

One linked bridge, idle for a fixed time between two `/debug` reads, 3 tries each:

| Idle | 6 s | 8 s | 9 s | 10 s | 11 s | 12 s | 14 s | 16 s |
|---|---|---|---|---|---|---|---|---|
| New instance | 0/3 | 0/3 | 0/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |

The object hibernates after between 9 and 10 s idle, so the 20 s waits hold about 10 s of slack each. A test can't poll
`/debug` to watch for it, since each read wakes the object and restarts the idle time.

### Overlap with unit tests

From reading the tests; nothing was changed or timed separately, apart from the test durations in baseline run 1.

- "names Notion's failure…" (22.8 s) and "names GitHub's failure…" (15.9 s) walk through failures that
  `packages/core/test/notion.test.ts` and `github.test.ts` also cover. Each includes a real 10 s client timeout.
- What only e2e proves there is that the Worker's `fetch` behaves this way in workerd (redirects, aborting a hung
  request) and that the answer reaches `otto say`. One case of each may be enough, but that is a coverage decision.
- Hibernation, restarts, Access expiry, the browser and the bridge's processes need the real thing.

## Recommended next step

Build once and run 4 workers, as one change. Four was measured six times, holds on 4 CPUs, and leaves the test code as
it is. Eight is faster here, but it has one run behind it and would oversubscribe a 4-CPU machine.

### Implementation

1. Add a `globalSetup` file for the e2e project that runs `npm run build -w @otto/phone` once and fails the run if the
   build fails.
2. Remove `build` from `packages/host-cloudflare/test/wrangler.jsonc`. Keep it in the deployed `wrangler.jsonc`.
3. In the e2e project of `vitest.config.ts`, replace `fileParallelism: false` with `maxWorkers: 4` and
   `sequence: { groupOrder: 1 }`. Without `groupOrder`, a plain `vitest run` over both projects stops with "different
   'maxWorkers' but same 'sequence.groupOrder'" (checked, as was the fix).
4. Update `.factory/CONTEXT.md`, which says files run one at a time and every start rebuilds the phone app.

### Risks

| Risk | Seen? | Mitigation |
|---|---|---|
| Something still writes `dist` during a run (a manual build, `npm run dev`, a second e2e run in the same checkout) | Yes, with per-start builds | Build only in `globalSetup`; don't run these side by side in one checkout |
| `freePort()` closes the port before Wrangler binds it, so another file could take it | No, in 360 starts | If it appears, retry the start on a new port |
| Timing assertions (login expiry, deadlines, routine intervals) slip on a slower or busier CPU | No, up to 8 workers | Validate on CI; drop to 2 workers if it flakes |
| Shared state between files | No | Files already use their own temp state, `OTTO_HOME` and servers; keep it so for new files |
| Phone app edits during `vitest --watch` aren't rebuilt | Not tested | Restart the run |
| Failures are harder to read with interleaved output | Not assessed | Output is already labelled and printed per failed test |

### Verification

1. Locally, run the full suite at least 5 times without the duration cache. Expect every test to pass, at about 210 s on
   a comparable machine, and the test count to match `main`.
2. Run `npx vitest run` (both projects), and one e2e file alone after deleting `packages/phone/dist`.
3. Break the phone build on purpose and check that the run fails with its error.
4. **On CI, as follow-up:** run the job at least 5 times on `ubuntu-24.04`. Record wall clock and failures, and compare
   with recent `main` runs that have the same files. Keep the 20-minute limit until then.
5. If CI flakes, try 2 workers before reverting.

### Projections (not measured)

- **CI:** if CI scales as this machine does, about 14 min of tests would become about 4 min. CI's CPUs, memory
  and disk weren't tested here, so check this rather than plan on it.
- **Floor:** a run can't be shorter than its slowest file, `otto` at about 94 s. More workers stop helping there.
- **Shorter hibernation waits:** 12 s instead of 20 s would save 80 s serially, but only about 20 s with 4 workers.

## Proposed follow-up work

1. Implement the recommendation and validate it on CI.
2. Once that is stable, split `otto.e2e.test.ts`, which holds three of the ten hibernation waits, to lower the floor.
3. Consider a shared `hibernate()` helper with a shorter wait. Keep the new-instance assertion, and measure the margin on
   CI first: a wait that is too short fails the test, it doesn't pass it falsely.
4. Decide whether the Notion and GitHub failure walks need every case in e2e, given the unit tests.
5. Move the copied `startWrangler` helpers into `processes.ts`, which gives one place for a port retry.

Reusing one `wrangler dev` across files isn't proposed: all startups together cost about 9% of the serial run, and
sharing would give up isolated storage, clocks and settings.

## Limits

- One arm64 machine. Two baseline runs, and one run each for 1, 2 and 8 workers.
- Six passes at 4 workers can't rule out a rare flake.
- Pinning to 4 CPUs limits the CPU count only. It doesn't imitate a CI runner's speed, memory or disk.

## Appendix: prototype

Reverted after measuring. Apply the diff on `e43f658` and add the two files below it. `E2E_CONFIG` turns on build once,
`E2E_WORKERS` sets the workers, and `E2E_TRACE` names a file for the timestamps, one JSON line per interval.

```sh
# Baseline
E2E_TRACE=/tmp/base.trace npm run test:e2e -- --reporter=default --reporter=json --outputFile.json=/tmp/base.json
# Build once, 4 workers (prefix with `taskset -c 0-3` for the pinned runs)
E2E_CONFIG=wrangler.prebuilt.jsonc E2E_WORKERS=4 E2E_TRACE=/tmp/w4.trace npm run test:e2e
# The baseline breakdown, from the trace and the wall clock in seconds
node breakdown.mjs /tmp/base.trace 784.8
```

Set `WRANGLER_SEND_METRICS=false` for each, and delete `node_modules/.vite/vitest` and any old trace file first.

`breakdown.mjs`, kept outside the repository:

```js
// node breakdown.mjs <trace> <wall-clock seconds>   (serial runs only: parallel files overlap by design)
import { readFileSync } from "node:fs";
const [, , file, wall] = process.argv;
const all = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
// A sleep still pending when the next wait starts was never waited for: it lost a race. Its time is test work.
const lost = all.filter(
	(a) => a.kind === "sleep" && all.some((b) => b !== a && b.pid === a.pid && b.from > a.from && b.from < a.to),
);
const kept = all.filter((t) => !lost.includes(t));
// Each slice of time goes to one bucket, the first that covers it, so no time counts twice.
const order = ["build", "wrangler", "hibernate", "sleep"];
const seconds = Object.fromEntries([...order, "remaining"].map((kind) => [kind, 0]));
const edges = [...new Set(kept.flatMap((t) => [t.from, t.to]))].sort((a, b) => a - b);
for (let i = 1; i < edges.length; i++) {
	const kind = order.find((k) => kept.some((t) => t.kind === k && t.from < edges[i] && t.to > edges[i - 1]));
	if (kind) seconds[kind] += (edges[i] - edges[i - 1]) / 1e3;
}
seconds.remaining = Number(wall) - order.reduce((sum, kind) => sum + seconds[kind], 0);
console.log(seconds, `sleeps: ${kept.filter((t) => t.kind === "sleep").length}, lost races: ${lost.length}`);
```

The diff:

```diff
diff --git a/packages/host-cloudflare/test/processes.ts b/packages/host-cloudflare/test/processes.ts
index 0ed6921..ceab43e 100644
--- a/packages/host-cloudflare/test/processes.ts
+++ b/packages/host-cloudflare/test/processes.ts
@@ -1,5 +1,7 @@
 // The end-to-end tests' processes: `wrangler dev` hosting Otto's test Worker, and the bridge's CLI.
 import { type ChildProcess, spawn } from "node:child_process";
+import { appendFileSync } from "node:fs";
+import { expect } from "vitest";
 import { createServer } from "node:net";
 import { join } from "node:path";
 import { fileURLToPath } from "node:url";
@@ -8,7 +10,12 @@ import { nextUtcMidnight } from "@otto/core";
 export const root = fileURLToPath(new URL("../../../", import.meta.url));
 export const wranglerBin = join(root, "node_modules/wrangler/bin/wrangler.js");
 export const cli = join(root, "packages/factory-bridge/src/cli.ts");
-export const config = join(root, "packages/host-cloudflare/test/wrangler.jsonc");
+export const config = join(root, `packages/host-cloudflare/test/${process.env.E2E_CONFIG ?? "wrangler.jsonc"}`);
+const trace = (kind: string, from: number, to: number) => {
+	if (!process.env.E2E_TRACE) return;
+	const file = expect.getState().testPath?.split("/").at(-1);
+	appendFileSync(process.env.E2E_TRACE, `${JSON.stringify({ kind, from, to, file, pid: process.pid })}\n`);
+};
 
 export const freePort = () =>
 	new Promise<number>((resolve) => {
@@ -18,14 +25,39 @@ export const freePort = () =>
 		});
 	});
 
-export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
+export const sleep = (ms: number) => {
+	const from = Date.now();
+	return new Promise((resolve) =>
+		setTimeout(() => {
+			if (ms >= 300) trace(ms === 20_000 ? "hibernate" : "sleep", from, Date.now());
+			resolve(undefined);
+		}, ms),
+	);
+};
 
 /** A child in its own process group, so killing it takes workerd down too. `name` labels its output. */
 export function start({ name, args, env }: { name: string; args: string[]; env: Record<string, string> }) {
 	const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, detached: true });
 	let output = "";
-	child.stdout?.on("data", (chunk) => (output += chunk));
-	child.stderr?.on("data", (chunk) => (output += chunk));
+	const spawned = Date.now();
+	let building = 0;
+	let built = 0;
+	let ready = 0;
+	const onData = (chunk: Buffer) => {
+		output += chunk;
+		const now = Date.now();
+		if (!building && output.includes("[custom build] Running")) building = now;
+		if (building && !built && output.includes("Your Worker has access")) {
+			built = now;
+			trace("build", building, built);
+		}
+		if (!ready && output.includes("Ready on")) {
+			ready = now;
+			trace("wrangler", spawned, ready);
+		}
+	};
+	child.stdout?.on("data", onData);
+	child.stderr?.on("data", onData);
 	return {
 		name,
 		child,
diff --git a/vitest.config.ts b/vitest.config.ts
index 880ab6e..01e8fa4 100644
--- a/vitest.config.ts
+++ b/vitest.config.ts
@@ -11,7 +11,10 @@ export default defineConfig({
 					// Runs workerd under `wrangler dev`, stops and restarts it, and waits for Otto to hibernate.
 					testTimeout: 180_000,
 					hookTimeout: 120_000,
-					fileParallelism: false,
+					...(process.env.E2E_WORKERS
+						? { maxWorkers: Number(process.env.E2E_WORKERS) }
+						: { fileParallelism: false }),
+					...(process.env.E2E_CONFIG ? { globalSetup: ["packages/host-cloudflare/test/build-phone.ts"] } : {}),
 				},
 			},
 		],
```

`packages/host-cloudflare/test/build-phone.ts`:

```ts
import { execFileSync } from "node:child_process";
export default function setup() {
	const from = Date.now();
	execFileSync("npm", ["run", "build", "-w", "@otto/phone"], { stdio: "inherit" });
	console.log(`phone built once in ${Date.now() - from} ms`);
}
```

`packages/host-cloudflare/test/wrangler.prebuilt.jsonc` is `wrangler.jsonc` without its `build` block:

```sh
cd packages/host-cloudflare/test && sed '/"build": {/,/^\t},/d' wrangler.jsonc > wrangler.prebuilt.jsonc
```
