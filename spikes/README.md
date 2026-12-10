# Spikes

> **PROTOTYPES, throwaway.** This branch (`spikes`) holds the spikes that check [ADR-0001](../docs/adr/0001-otto-lives-in-a-durable-object.md) before Otto is built. Nothing here is merged to `main`; `main` gets only the decisions they settle.

Each spike is self-contained, with its own `package.json` (exact versions pinned) and a README. Each README gives the question, how to run it, and the verdict.

| Spike | Question | How it runs | Verdict |
|---|---|---|---|
| [parked-tool](./parked-tool) | Can a pi-durable tool in a Durable Object call the laptop through the bridge? It has to park until the result comes back, and survive an offline bridge, a dropped link, eviction, hibernation and a missed deadline | Locally: `npm run spike` | **Works**: all six scenarios pass |
| [access-websocket](./access-websocket) | Do the bridge (service token) and the owner (browser login) both get a WebSocket through Cloudflare Access? | On your account: `npm run wizard` | **Works.** The service token's upgrade gets 101; the deployed object hibernates with the socket open. Access checks a socket only when it opens, so the object must close sockets to cut a client off |
| [remote-env](./remote-env) | Can the object use pi-env's `RemoteExecutionEnv` over the bridge's WebSocket (pi-env 1.8.0's `transport`), so pi-durable's coding tools run on the laptop? | Locally: `npm run spike` | **Works.** Full fidelity and streaming output. The object hibernates if the connection closes when the Harness is idle. But a drop or eviction fails the call and kills the command, and it can't wait for an offline laptop |
| [chord-link](./chord-link) | Can Chord's link run through a Durable Object, with the bridge serving the TUI? | Locally: `npm run spike` | **Works, but an open Chord link keeps the object awake.** The Chord host runs a heartbeat `setInterval` whenever it has a link. The bridge serves the TUI (the launcher needs Node 26.5.1+). Calls reject on a drop and are never resent |

The pinned versions are `@earendil-works/pi-durable`, `pi-ai` and `chord` at 1.8.0 (released 2026-12-03), and `wrangler` 4.170.0.

**Upstream news that bears on ADR-0001.** pi-env 1.8.0 adds:
- a `transport` option on `Connection`, which runs over any byte stream (much of what pi #10846 asked for);
- `pi-env agent`, a daemon that dials out through Radius.

The ADR's "revisit" trigger was #10846. `remote-env` checks it.
