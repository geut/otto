---
status: accepted
date: 2026-12-03
---

# Otto lives in a Durable Object, and laptop tools are parked calls over the factory bridge

Otto must be always on and reachable from the phone, cost nothing while idle, and need no server to run. The factory stays on the owner's laptop, often asleep, with its API on loopback.

We decided:
- **Hosting:** Otto's harness (`pi-durable`) runs in a Cloudflare Durable Object, with its storage in DO SQLite.
- **The link:** the factory bridge runs next to the factory and dials out to the object over a WebSocket, authenticated by a Cloudflare Access service token. It runs `pi-env` locally.
  - The link is a hibernatable socket, and it carries only our own small request protocol.
  - It is not a Chord link: an open Chord link keeps the object awake (see below).
- **Tool calls on the laptop:** each one is a keyed request. The tool *parks* until the bridge's result arrives as a signal, or until its deadline. Parked calls survive disconnects, eviction and hibernation.
- **Clients:** the TUI and the phone reach the Conversation over Chord links. A link is open only while someone is watching: the TUI is running, or the phone app is in the foreground.
  - The phone links to the object directly.
  - The TUI links through the bridge, which serves it locally.

The spikes on the `spikes` branch checked this: `spikes/parked-tool` covers the parked calls and `spikes/chord-link` the Chord links.

## Considered options

- **Otto on the laptop, with a relay for the phone.** This is the simplest option, and it is upstream Pi's direction (p2/p3 with Radius). Rejected because Otto would go silent whenever the laptop sleeps.
- **A VPS (Hetzner) with iroh to the laptop.** This is the only option with a real peer-to-peer link. Rejected because of the operations work (patching, TLS, backups, our own login), and because `pi-env` has no iroh bridge yet (pi #10624, step 5).
- **Managed hosts carrying iroh.** Cloudflare Containers have no UDP, and Fly Machines cannot carry QUIC or be woken by UDP. Either one would leave iroh relay-only.
- **Chord as the bridge's always-on link.** Chord already carries the clients, and its link works inside a Durable Object.
  - Rejected because an open Chord link keeps the object awake. Chord's host runs a heartbeat timer whenever it has any link (`host/host.ts`, 1.8.0). With a link open and no traffic, the object never hibernated. A plain hibernatable socket let the object hibernate within 15 seconds idle.
  - Chord calls are also rejected when the link drops and are never resent, while laptop tools must survive drops.
- **`RemoteExecutionEnv` over a WebSocket.** It gives the best tool fidelity. Rejected for now because it needs an unmerged patch (pi #10846). Its calls also live in memory, so a dropped connection loses them, and its 5-second pings keep the object awake.

## Consequences

- **The factory's `act` token never leaves the laptop.** The bridge holds it and proxies the API; the object never does.
- **A dropped `bash` call can end with an unknown outcome.** That stays true until upstream ships exec jobs that survive disconnects. Parked calls also don't stream their output.
- **We own a small protocol for requests, resends and duplicates** between the object and the bridge.
- **A watched Conversation keeps the object awake.** That is the price of live updates. So clients link when they show Otto and unlink when they stop:
  - the bridge links for the TUI when the TUI starts and unlinks when it exits;
  - the phone links in the foreground only;
  - digests and Needs you reach the phone as notifications, not over a link.
- **The TUI's view goes through the bridge, so it must show when the object can't be reached.** Otherwise it keeps showing the last values as if they were live.
- **The owner's laptop needs Node 26.5.1 or later**, for Chord's TUI launcher.
- **`pi-durable` and Chord are experimental, so their versions are pinned.**
- **When to revisit:**
  - move to `RemoteExecutionEnv` once pi #10846 and keyed exec jobs land;
  - consider iroh once `pi-env` ships its iroh bridge;
  - let Chord carry the bridge's link too, if its host stops ticking while its links are idle.

  The core never imports its host, so moving means writing a new host adapter, not rewriting Otto.
