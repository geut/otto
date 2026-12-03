# Spike: a parked tool in a Durable Object

> **PROTOTYPE, throwaway.** This spike answers one question and is never built on. It runs locally only (`wrangler dev`), and the model is pi-ai's scripted `fauxProvider`, so no keys are needed.

**Question.** Can Otto's harness (`pi-durable` 1.8.0) in a Durable Object call a tool that runs on the laptop? The call goes as a keyed request over the factory bridge's WebSocket. The tool parks until the result arrives as a signal, and it has to survive these four cases:
- the bridge being offline;
- a dropped link;
- the object being evicted;
- a bridge that never comes back.

## Run

```bash
npm install
npm run spike     # starts wrangler dev on :8791, runs scenarios A–F (about 1.5 min), prints the object's state after each step
```

Or by hand: `npm run dev` in one terminal, `npm run bridge` in another, then `curl -X POST localhost:8791/ask -d '{"text":"uname -a"}'`. Read the state with `curl localhost:8791/state` and the answer with `curl 'localhost:8791/answer?id=<submissionId>'`.

## What's in it

- `src/worker.ts` is the `Otto` Durable Object. It holds:
  - a `Harness` on DO SQLite, woken by its alarm through `onWake`, as in pi-durable's own test worker;
  - one tool, `laptop_bash`;
  - a host table, `bridge_requests`;
  - a hibernatable WebSocket for the bridge (`ctx.acceptWebSocket`, with `ping`/`pong` answered by the runtime).
- `laptop_bash` works like this:
  1. It memoizes a request ID (`api.memo`), so a rerun gets the same one.
  2. It stores the request and sends `{run, requestId, command}` if a bridge is connected.
  3. It parks: `{ kind: "sleep", signals: [BridgeResult.key("result")], until: now + deadline }`.
  4. When it wakes, it returns either the result or "the bridge did not answer before the deadline".
- The protocol between the object and the bridge has five messages:
  - `hello`: on every connect, the object sends every pending request again.
  - `run`: the bridge runs a request ID at most once. Its journal (`.bridge-journal.json`) keeps the result, and a repeated `run` gets the kept result back.
  - `result`: the object turns it into `harness.signal(taskId, BridgeResult, "result", …)` and deletes the pending row.
  - `ack`: carries the signal's outcome (`delivered`, `duplicate`, `closed`, …) back to the bridge.
  - `cancel`: sent when the deadline passes or the call is stopped.
- `bridge.mjs` is the bridge. `run.mjs` is the scenario runner.

## Verdict: **it works.** All six scenarios pass (run on 2026-12-03, workerd via wrangler 4.170.0)

| | Scenario | Result |
|---|---|---|
| A | Bridge connected | The tool parks, the bridge runs the command, and the signal is `delivered`. The tool wakes with the output. It takes about 30 ms on the object's side. |
| B | Bridge offline when the tool is called | The request waits (`sends: 0`). The object holds no work: `harness wake: {"active":false,"at":<deadline>}`, so only an alarm is set. When the bridge connects, `hello` sends the request again, and it completes. |
| C | The link drops after the command ran, before its result was sent | The bridge reconnects and the object sends the `run` again. The bridge answers from its journal: "already ran (exit 0), sending the kept result, not running it twice". **The command ran once.** |
| D | The object is evicted (workerd killed) while the tool is parked | After the restart the constructor runs, the tool is still `sleeping`, and the request is still pending. When the bridge connects, the call completes. **The command ran once.** |
| E | The bridge never returns | The alarm fires at the deadline, the tool wakes `expired`, the request is dropped, and the model gets the "did not answer" error. A bridge that connects afterwards gets nothing, and **the command never ran**. |
| F | The object hibernates while the tool is parked (a 25 s command with a 60 s deadline, and nothing touches the object) | The bridge's `result` message starts the object again: "object started (constructor ran)" lands between the park and the result. The Harness reopens, the signal is `delivered`, and the tool wakes with the output. **This is the production path for any long command.** |

Scenario D, from the run:

```
  ┌ state: parked before the restart
  │ tool slots: [{"name":"laptop_bash","status":"sleeping"}]
  │ pending bridge requests: [{"id":"3a870655","sends":0}]
▸ workerd (the object's process) killed
  │   12:52:30.282 object started (constructor ran)
  [bridge] run 3a870655: "echo D ran >> .wrangler/spike-runs.log; echo survived a restart of the object"
  │   12:52:30.343 bridge said hello; resending 1 pending request(s)
  │   12:52:30.352 result for 3a870655: signal delivered
▸ answer to 33: {"status":"done","answer":"The laptop answered:\nexit 0\nsurvived a restart of the object\n"}
▸ the command ran 1 time(s) on the laptop
```

## What we learned

1. **The object must finish a close handshake itself.** In the first run, scenario C hung: the bridge's `close()` never completed, because the hibernatable socket did not answer the Close frame. The bridge sat in `CLOSING`, never reconnected, and the call ran out its deadline. Two fixes:
   - `webSocketClose` calls `ws.close(...)`;
   - the bridge reconnects anyway if a close goes unanswered for 3 s.

   The real bridge needs both.
2. **Running at most once comes from the bridge's journal, not from pi-durable.** pi-durable gives the stable key (`api.memo` plus `replay: "safe"`). The bridge must keep a journal keyed by request ID that outlives its process. The journal also lets a result outlive a drop: the bridge doesn't need to resend on its own, because the object's `hello` resend pulls it.
3. **"Unknown outcome" is narrower than ADR-0001 says.** When the deadline passes on a request that was never sent (`sends: 0`), the command certainly did not run, and the tool can say so. The outcome is unknown only when it was sent and no result came back.
4. **A parked call costs an alarm, not a running object.** While parked, `harness.wake()` is `{active: false, at: deadline}`. The bridge's socket is hibernatable and its pings are answered by the runtime, so the object hibernates with the socket open.
   - Local workerd does hibernate: scenario F shows it, and so does the Access spike's `--hold`.
   - The one thing that keeps it awake is an open request into the object. Here that was the runner's `/answer` wait, so F waits without one.
   - For Otto, the phone and TUI must not hold long requests into the object either. They should use a hibernatable socket too.
5. **What's still missing, as ADR-0001 expected:**
   - **No streaming.** `api.output()` from a parked call can't carry the bridge's output while it runs. Long commands would need `details` updates or a different tool shape.
   - **Deadlines.** Here a call can carry its own (`deadline_seconds`, set in F), with a default from `DEADLINE_MS` (15 s, or 8 s in the runner). Real tools need a sensible default each: `factory status` takes seconds, a test run takes minutes.
