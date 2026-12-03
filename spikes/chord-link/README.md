# Chord link through a Durable Object

> **PROTOTYPE, throwaway.** A spike that answers one question. It has no tests and no polish, and nothing here is meant to be kept.

Pinned: `@earendil-works/chord`, `pi-durable`, `pi-ai` and `pi-schema` at 1.8.0; `wrangler` 4.170.0; `ws` 8.23.1; `esbuild` 0.28.2. Source references are to the pi monorepo at e992b7f (`packages/chord/src/...`).

## 1. The question

Can Chord's link run through a Cloudflare Durable Object, with a local Node process (the factory bridge) serving Chord's TUI on the laptop? This breaks down into:

1. Can a Chord host inside the DO accept a `webSocketLink` on a WebSocket the DO accepted, and can it hibernate?
2. Can the bridge dial out and hold the DO's object?
3. Can the bridge serve Chord's TUI so that it shows the DO's Conversation?
4. What happens when the link drops?
5. Can a phone-style client hold the object directly?

## 2. How to run

```bash
npm install
npm run spike                 # about 70 s; SKIP_IDLE=1 npm run spike skips the idle tests (about 12 s)
```

The runner (`run.ts`) does the following:
- starts `wrangler dev` on :8795 (inspector :9295), with fresh state in `.scratch/wrangler-state`;
- starts the bridge (`bridge/main.ts`) on :8796, with its data in `.scratch/bridge-data`;
- drives steps 1 to 7 and stops only the processes it started.

The full output of the last run is in `.scratch/spike-output.txt`. Everything local goes in `.scratch/`, which git ignores.

To see the real TUI in a terminal, you need **Node 26.5.1 or later** (see step 3). Use three terminals:

```bash
npm run dev                   # Otto's DO (wrangler dev :8795)
npm run bridge                # the bridge (:8796), writes .scratch/bridge-data/owner-token
node tui.ts                   # Node >= 26.5.1: Chord's launcher → bridge → DO. Type a line, Enter; Ctrl-C quits
```

Files:

| File | What it is |
| --- | --- |
| `src/contracts.ts` | The shared contracts: `Conversation` (address `otto`, served by the DO) and `OttoView` (address `server`, served by the bridge). |
| `src/worker.ts` | The DO. It holds a pi-durable `Harness` on DO SQLite with `fauxProvider`, and a Chord host at `otto` whose `Conversation` follows `harness.observeConversation` through `self.follow` (as in pi-durable's `test/examples/36-durable-views.ts`). |
| `src/hibernating-link.ts` | A Chord `Link` fed by `webSocketMessage` and `webSocketClose`. |
| `bridge/main.ts` | The bridge: Chord's app kit `startServer` with the TUI surface. `app.host.connect(webSocketLink(ws))` dials out to the DO, and the bridge dials again 1 s after a drop. |
| `bridge/plugins/otto-view/server.ts` | The bridge's facade: `OttoView` re-exposes the DO's `Conversation`. |
| `bridge/tui/main.ts` | The terminal entry, built into the TUI base bundle: it draws `OttoView` and a prompt. |
| `tui.ts` | The owner's launcher command. |

## 3. What each step prints

Every line is `time [who] …`. `[DO]` lines come from `GET /do/state`: the instance id (a new one after every eviction), its open links, `host.activity`, the Conversation window and the new events inside the object. `[bridge]` lines are the bridge's own reports.

| Step | What it does and prints |
| --- | --- |
| 0 | Starts the DO and prints its first state. |
| 1a | A Chord client on `webSocketLink` over `server.accept()` (as shipped) holds `Conversation`, calls `say` and gets the faux model's answer. |
| 1b | The same over `ctx.acceptWebSocket` and `HibernatingLink`. |
| 1c | Idle tests: (i) a raw hibernatable socket, idle 15 s, then a message; (ii) a Chord link with heartbeats of 10 min on both ends that holds nothing, idle 25 s, with the frame counts and the instance id before and after; then 15 s after the link closes. |
| 2 | The bridge starts, dials out and holds `Conversation`. Prints the bridge's state and the DO's links. |
| 3 | The TUI routes `/_chord/tui/base` and `/_chord/tui/start` (with and without the token) and the base bundle; the real launcher's result on this Node; then a scripted client on the bridge's `/chord` with the owner token (exactly what the launcher relays) holds `OttoView` and says something. |
| 4 | Two `slow(4000)` calls (the bridge's own, and the TUI's through the facade), then `ws.terminate()` on the bridge's link, then a `say` while it is down. Prints the rejections, the reference states, the re-dial, the parked call's result and the DO's events. |
| 5 | A phone-style client (Node's global, WHATWG `WebSocket`) holds `Conversation` on the DO directly and says something; the TUI client's view shows it. |
| 6 | The TUI client holds the DO's own `Conversation` through the bridge, then releases it. |
| 7 | The other wiring: a bare Chord host as the bridge, routing `otto` to the DO, which takes it as its parent; then a second such bridge. |

## 4. Verdict

| # | Question | Verdict |
| --- | --- | --- |
| 1 | Chord host in a DO, link on a DO-accepted socket | **Works**, both as shipped and over the hibernation API with a small adapter |
| 1 | …and the DO hibernates while a link is open | **No.** Any open Chord link keeps the DO in memory |
| 2 | Bridge dials out and holds the object | **Works** |
| 3 | Bridge serves the TUI, which shows the DO's Conversation | **Partly.** The serving side and a scripted client through the bridge work. The real launcher needs Node 26.5.1+, and the sandbox has 24.11.1 |
| 4 | Drop and reconnect | **Works.** Calls in flight reject, calls made while down park and are sent after the reconnect, and state resumes from DO SQLite |
| 5 | Phone holds the DO's object directly | **Works** (with a WHATWG `WebSocket` client, not a real browser) |
| 6 | A TUI holds the DO's own type *through* the bridge | **No.** The DO closes the link with a protocol error |
| 7 | Bridge as the DO's parent (a relay) | **Works for one bridge only.** It is also not possible with the app kit |

### Step 1: the link in a DO works, as shipped and over hibernation

pi-durable 1.8.0 does expose a Conversation to Chord. `harness.observeConversation(id, observer, ctx)` plugs straight into `self.follow`, the Harness runs on `openDurableObjectSqliteStorage(ctx.storage)`, and the object derives its members from that view. The worker bundles to 2.2 MiB (544 KiB gzipped).

```
[client-std] held: live, served by 5ff86277
[client-std] say -> submission 8
[client-std] entries: [ 'pi.user: hello over the standard WebSocket API',
                        'pi.assistant: Otto heard: hello over the standard WebSocket API' ]
[DO]   std link client-std accepted as {"kind":"owner","via":"client-std"} (webSocketLink, server.accept())
[client-hib] say -> submission 12
[DO] instance 5ff86277 (construction #1); hibernatable sockets [chord:client-hib]
[DO]   hib link client-hib accepted as {"kind":"owner","via":"client-hib"} (ctx.acceptWebSocket + HibernatingLink)
```

On the hibernation API, `webSocketLink` gets no frames: it listens with `addEventListener("message" | "close")` (`link/websocket.ts:62,70`), and a hibernatable socket delivers frames to `webSocketMessage` instead. `Link` is a public interface with four methods (`link/link.ts:4`), so `src/hibernating-link.ts` (70 lines) is the documented seam rather than a patch.

### Step 1: no hibernation while a link is open

Local workerd does hibernate. A raw hibernatable socket that stays idle for 15 s wakes a new instance. A Chord link with 10-minute heartbeats, zero frames and no holds keeps the same instance:

```
[raw] instance 5ff86277 got before idle
[raw] instance 4209e1a9 got after 15 s idle <- a new instance got it: the object hibernated with the socket open
[client-idle] frames in the 25 s: sent 0, received 0; DO instance 4209e1a9 -> 4209e1a9 (same: it did NOT hibernate)
[runner] 15 s after the link closed: DO instance ec3e932c (new: it hibernated once the link was gone)
```

The cause is in `host/host.ts:1830-1842`. A Chord host runs `setInterval(tick, min(ping, close) / 10)` while it has *any* link, and clears it only when the last link goes (`host.ts:1694`). The default heartbeat also sends a ping after 15 s of silence on each end (`host/README.md:139`).

The app kit gives the bridge no heartbeat option. `startServer` makes its host with `timeouts` only (`node/app/app.ts:344-352`), so a bridge built on the app kit would ping the DO every 15 s anyway.

Even if the runtime evicts the object anyway (a deploy or a reset), Chord's link state (handshake, hold ids, calls) lives in memory. The socket can survive the eviction, but the link cannot. `worker.ts` closes such a socket with code 4001, and the peer re-dials and re-holds.

### Step 2: the bridge dials out and holds the object

```
[bridge] dialing {"name":"factory-1-g1","mode":"hib"}
[bridge] link-open {"name":"factory-1-g1"}
[bridge] conversation-ref {"state":"live"}
[bridge] its Conversation reference: live, served by DO instance ec3e932c
[DO]   hib link factory-1-g1 accepted as {"kind":"bridge","factory":"factory-1"} (ctx.acceptWebSocket + HibernatingLink)
```

The bridge's host `connect`s the dialed socket as its **parent** link, and the DO `accept`s the bridge as a **child**. The bridge's `Conversation` reference was made before any link existed, and it goes live on the connect.

### Step 3: the TUI is served, but the launcher needs Node 26.5.1+

```
[runner] GET /_chord/tui/base (public) -> 200 "f1502ff9eb0573d0"
[runner] GET /_chord/tui/start without a token -> 401
[runner] GET /_chord/tui/start with the owner token -> 200 {"base":"f1502ff9eb0573d0","script":"/_chord/tui/base.f1502ff9eb0573d0.js",...}
[runner] GET /_chord/tui/base.f1502ff9eb0573d0.js -> 200, 618013 bytes of terminal base bundle
[runner] the real launcher here (node tui.ts, Node 24.11.1) exits 1: Error: the terminal client needs Node 26.5.1 or later for its sandbox (this is Node 24.11.1)
[tui-client] holds OttoView on the bridge: live; factory factory-1, DO instance ec3e932c
[tui-client] OttoView entries (re-exposed from the DO): [ 'pi.user: hello from the laptop TUI',
                                                         'pi.assistant: Otto heard: hello from the laptop TUI' ]
```

The Node gate is `node/tui/sandbox.ts:120-124` (`requireSandboxNode`, called at `node/tui/launcher.ts:102`).

The scripted client does what the launcher does for its sandbox: a `ws` socket to `/chord` with `authorization: Bearer <owner token>` (`launcher.ts:171,309-311`). The TUI's own frames were not seen here. To see them, run `node tui.ts` with Node 26.5.1+, as shown in section 2.

### Step 4: a drop rejects calls in flight, parks new calls and resumes state

```
[bridge] dropping {"generation":1}
[bridge] link-closed {"name":"factory-1-g1","code":1006,"reason":""}
[bridge] conversation-ref {"state":"loading"}
[bridge] slow-rejected {"label":"bridge-own","error":"unavailable: the link closed"}
[tui-client] OttoView while the bridge has no link: ref.state live, 6 entries (last values kept)
[tui-client] slow via the bridge: rejected: unavailable: the link closed
[bridge] dialing {"name":"factory-1-g2","mode":"hib"}
[bridge] conversation-ref {"state":"live"}
[tui-client] say made while down: resolved: submission 20
[DO]   slow(bridge-own) handler aborted: the link closed
[DO]   slow(tui-via-bridge) handler aborted: the link closed
[DO]   say("typed while the bridge's link was down") from {"kind":"bridge","factory":"factory-1"} -> 20
```

What Chord does on a drop:

- **Calls in flight reject** with `unavailable` and are never resent (`remote/README.md:189`). The DO aborts their handlers.
- **Calls made while down park** on the loading reference and are sent after the re-hold.
- **Holds are restored, but only once the app dials again.** Chord does not reconnect a parent link itself (`remote/README.md:258`); the bridge re-dials after 1 s and Chord re-holds.
- **State resumes** from DO SQLite: the re-hold brings a fresh snapshot.
- **The facade stayed `live` through the drop.** A TUI on `OttoView` cannot tell that Otto is unreachable; it shows the last values.
- **The DO's object restarts on reconnect.** Its `Conversation` object for the bridge ends with the link and activates again (linger 0).

### Step 5: the phone path works

```
[phone] held: live, served by ec3e932c, 8 entries
[phone] say -> submission 24
[tui-client] the laptop TUI's view shows the same: [ 'pi.user: hello from the phone', 'pi.assistant: Otto heard: hello from the phone' ]
[DO] open links seen by this instance: [factory-1-g2(bridge,hib), phone(phone,hib)]
```

### Step 6: a TUI cannot hold the DO's own type through the bridge

```
[DO]   host onError: {"kind":"protocol_error","error":"hold: an origin on a child link"}
[bridge] link-closed {"name":"factory-1-g2","code":1000,"reason":"link closed"}
[runner] in 3 s the bridge's link to the DO closed 3 time(s); the direct reference is loading
```

The bridge relays a hold for an address it has no route for over its parent path (`host/destination.ts:65-68`). Relayed messages carry an `origin`, which Chord honours only on parent and route links. On the DO's child link it is a protocol error (`remote/host-link.ts:183`; decision "Origins only from relays"), so every re-dial fails the same way until the hold is released. A TUI must therefore hold a type that the bridge serves, such as the facade.

### Step 7: a bridge as the DO's parent relays, but only one bridge can

```
[DO]   hib link relay-A connected as this host's PARENT ({"kind":"bridge","factory":"relay-A"})
[DO]   Conversation object activated for {"kind":"owner","via":"relay-A-tui"}
[DO]   say("hello through a relaying bridge") from {"kind":"owner","via":"relay-A-tui"} -> 28
[DO]   host.connect refused relay-B: connect: this host has an open parent link
[relay-B-tui] a second relaying bridge (a second factory): {"kind":"loading"}
```

As a relay, the TUI holds the DO's own type, and the DO sees the TUI's principal rather than the bridge's. But a host has one parent at a time (`host/host.ts:1129`), so a second factory's bridge is refused, and its TUI just waits in `loading`.

This wiring also needs a hand-built bridge. `host.route` must come before `load`, and `startServer` creates its host and loads the plugins internally with no hook in between (`node/app/app.ts:344, 433`). The only routes the app kit makes are for forked Node worker kinds.

## 5. What it means for Otto

1. **A Chord link held open keeps Otto's DO awake.** That conflicts with ADR-0001's "cost nothing while idle". It is the same reason the ADR rejected `RemoteExecutionEnv` ("its pings keep the object awake"), and it holds even with long heartbeats, because of the host's interval timer. So:
   - The bridge's always-on channel to the DO should **not** be a Chord link. Use a hibernatable socket with Otto's own small protocol: the parked calls of ADR-0001, with pings answered by `setWebSocketAutoResponse` or sent rarely.
   - Open a Chord link only while a person is looking: the TUI is open, or the phone app is in the foreground. The bridge can connect its parent link when `OttoView` gets its first holder and close it with the last.
   - This should be added to ADR-0001's consequences.
2. **The TUI wiring that works with Chord as shipped:**
   - The bridge runs Chord's app kit with the TUI surface and is a *child* of the DO.
   - A bridge plugin serves a facade (`OttoView`) that re-exposes the DO's `Conversation`.
   - The TUI holds the facade.
   - Many factories, and so many bridges, can be children of one DO. A relay is cleaner but allows only one bridge and no app kit (step 7).
   - Through the facade, the DO sees the bridge's principal, not the person's. That is fine for a single owner.
3. **The facade must expose the link's state itself.** It stays `live` while the bridge has lost Otto, so the TUI should show something like "Otto unreachable since …", which is the glossary's Snapshot. Add a member for it, for example from a writable the bridge sets on link open and close.
4. **Chord's call semantics confirm ADR-0001's parked calls for laptop tools.** A Chord call rejects on any drop and is never resent. Owner actions such as `say` are fine, because a rejection is visible and can be retried with a `requestId`.
   - In the child wiring, the DO cannot hold objects that the bridge serves: a host holds only over its parent and route links. So the laptop's tools cannot be Chord objects on the bridge.
   - The bridge would have to *pull* work from the DO, for example by holding a DO-served object of pending tool requests and calling a `complete` method. That matches the parked-call design. It is a suggestion, not something this spike built.
5. **The laptop needs Node 26.5.1+ for Chord's TUI launcher.** The bridge itself ran on Node 24.
6. **Smaller notes:**
   - Watching a member of a reference that is not live yet waits until it goes live. The bridge deadlocked when it awaited such a watch before dialing.
   - Give the DO-side `Conversation` a `linger` if re-activation on every reconnect matters.
   - pi-durable's Harness and Chord's host share the DO fine without Chord's store: the Harness keeps its own SQLite tables, and Chord holds no store here.
