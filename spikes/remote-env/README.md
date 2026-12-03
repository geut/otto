# Spike: RemoteExecutionEnv over the factory bridge

> **PROTOTYPE, throwaway.** This spike answers one question and is never built on. It runs locally only (`wrangler dev`), and the model is pi-ai's scripted `fauxProvider`, so no keys are needed.

**Question.** pi-env 1.8.0 added a `transport` option to `Connection`. Can Otto's Durable Object now use pi-env's `RemoteExecutionEnv` over the factory bridge's WebSocket? Then pi-durable's own coding tools (`read`, `write`, `edit`, `bash`) would run on the laptop with full fidelity. ADR-0001 rejected this option for three reasons, and this spike checks each:
- it "needs an unmerged patch (pi #10846)";
- its calls "live in memory, so a dropped connection loses them";
- its "5-second pings keep the object awake".

## Run

```bash
npm install
npm run spike     # wrangler dev on :8797 plus the bridge; scenarios A–F (about 1.5 min)
```

## What's in it

- **`src/worker.ts`, the `Otto` Durable Object.** It runs a Harness with `createCodingTools()`, and its `env` is a `RemoteExecutionEnv` on a `Connection` whose `transport` goes over the bridge's socket:
  - **Opening a session:** the transport sends `{env-open, token}`.
  - **Daemon bytes:** they travel as binary messages headed by the session's 32-character token, so several sessions can share the socket.
  - **Lifetime:** the connection is made on the first tool call. It closes 2 s after the Harness goes idle (`onWake` with `active: false`).
- **`bridge.mjs`, the bridge.** For each `env-open` it starts `pi-env serve --token <token>` (`localDaemon()`, the daemon built for this machine) and pipes its stdin and stdout. When the socket closes, it ends every daemon's stdin.
- **`run.mjs`, the scenario runner.**

The transport and session plumbing is about 60 lines in the object, and the bridge is about 70. Nothing in pi-env or pi-durable is patched.

## Verdict: **it works, and two of ADR-0001's three objections are gone.** Run on 2026-12-03 with pi-env, pi-durable and Chord 1.8.0, under workerd via wrangler 4.170.0.

| | Scenario | Result |
|---|---|---|
| A | The coding tools run on the laptop | `bash`, `write`, `edit` and `read` all run through the daemon. `notes.md` on the laptop ends as `"hi from Otto\n"`. **pi-env's client runs in workerd unmodified** (`nodejs_compat`). |
| B | Output streams while a command runs | The tool's live slot grows `tick 1` → `tick 1..4` once a second, as the daemon's bytes arrive. Parked calls can't stream at all. |
| C | Idle | 2 s after the Harness goes idle, the connection closes and the daemon exits. Then **the object hibernates** (instance `3fddb22d` → `f7a4a05f` after 20 s untouched). With the connection kept open, it **stays awake** (`f7a4a05f` → `f7a4a05f`), because of pi-env's 5 s ping `setInterval`. |
| D | The bridge crashes mid-command | The call fails ("the bridge disconnected"). The daemon sees its stdin close and **kills the command**: `runs.log` has `D start` but no `D end`. |
| D2 | The link drops mid-command, and the bridge keeps running | The same: the call fails and the command is killed. |
| D3 | The bridge and its daemon both die hard (SIGKILL to the process group) | The call fails, but **the command runs to its end with nobody listening** (`D3 end`). |
| E | The object is evicted mid-command | The call ends `interrupted` ("may have partially run"). The bridge sees the socket close and the command is killed. |
| F | No bridge connected | The tool fails **at once** ("no factory bridge connected"). A parked call would wait until its deadline. |

## What we learned

1. **"Needs an unmerged patch" is gone.** pi-env 1.8.0's `transport` option is enough. The bridge needs only `localDaemon()` from the npm package. That package ships the daemon for 8 platforms (32 MB); a real bridge needs just one of them.
2. **"Pings keep the object awake" is true, but only while the connection is open.** Closing it when the Harness goes idle makes it harmless. While a run is going, the object is awake anyway, for the model calls.
   - Every timer counts. My first run looked as if the object never hibernated. The cause was my own `/answer` endpoint, which left a 20-second timeout uncleared. pi-durable's `timers.js` says it outright: in Workers, "a pending timer keeps a Durable Object from hibernating or being evicted, even an unreferenced one".
3. **"A dropped connection loses its calls" still holds, and the laptop side is now clear.**
   - Any drop or eviction fails the call in flight. The command is killed, so its outcome is mostly known rather than unknown, but it may have partly run.
   - Only when the daemon itself is killed hard does a command outlive it, unseen.
   - A long command (a test run, `factory` work) is bound to the link staying up.
4. **It can't wait for an offline laptop.** The call fails at once. Parked calls wait, or say they never ran.

**What it means for Otto.** The two kinds of tool call complement each other:
- `RemoteExecutionEnv` suits short, interactive work: reading and editing files, quick commands, listing files. It gives full fidelity and streaming output, and it reuses pi-durable's own coding tools.
- Parked calls suit work that must outlive the link: long commands, factory operations, and anything that should wait for the laptop.

ADR-0001 can stop rejecting `RemoteExecutionEnv` and use both, each where it fits.
