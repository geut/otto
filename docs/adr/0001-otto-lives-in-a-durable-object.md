---
status: accepted
date: 2026-12-03
---

# Otto lives in a Durable Object, and runs laptop tools over the factory bridge

Otto must be always on and reachable from the phone, cost nothing while idle, and need no server to run. The factory stays on the owner's laptop, often asleep, with its API on loopback.

We decided:
- **Hosting:** Otto's harness (`pi-durable`) runs in a Cloudflare Durable Object, with its storage in DO SQLite.
- **The link:** the factory bridge runs next to the factory and dials out to the object over a WebSocket, authenticated by a Cloudflare Access service token.
  - The link is a hibernatable socket. It carries our own protocol for parked calls, and `pi-env` sessions as byte streams, each tagged with its session's token.
  - It is not a Chord link: an open Chord link keeps the object awake (see below).
- **Short, interactive tools run in a remote environment.** These are reading and editing files, quick commands and listing files.
  - They are pi-durable's own coding tools on `pi-env`'s `RemoteExecutionEnv`. Its `Connection` uses the bridge's socket as its transport, and the bridge starts `pi-env serve --token <token>` for each session.
  - The connection opens with the first tool call and closes shortly after the Harness goes idle.
- **Long or must-finish work runs as parked calls.** That means test runs, factory operations, and anything that should wait for the laptop. Each call is a keyed request that *parks* until the bridge's result arrives as a signal, or until its deadline. Parked calls survive disconnects, eviction and hibernation.
- **Clients:** the TUI and the phone reach the Conversation over Chord links. A link is open only while someone is watching: the TUI is running, or the phone app is in the foreground.
  - The phone links to the object directly.
  - The TUI links through the bridge, which serves it locally.
- **The object closes a socket once the Access login that opened it has expired.** Access checks a socket only when it opens, so an open socket outlives its login and even a revoked token. Before the object sends or handles a message on an expired socket, it closes the socket instead, and the client reconnects through Access.
  - On the bridge's socket, a remote-environment session in progress runs to its end first, because closing would fail its call.
  - Nothing is lost: a parked request is resent when the bridge reconnects, and opening a remote environment waits briefly for the bridge to come back.

The spikes on the `spikes` branch checked this:
- `spikes/access-websocket`: the link through Access, for the bridge's service token and the owner's login;
- `spikes/remote-env`: the remote environment;
- `spikes/parked-tool`: the parked calls;
- `spikes/chord-link`: the Chord links.

## Considered options

- **Otto on the laptop, with a relay for the phone.** This is the simplest option, and it is upstream Pi's direction (p2/p3 with Radius). Rejected because Otto would go silent whenever the laptop sleeps.
- **A VPS (Hetzner) with iroh to the laptop.** This is the only option with a real peer-to-peer link. Rejected because of the operations work (patching, TLS, backups, our own login), and because `pi-env` has no iroh bridge yet (pi #10624, step 5).
- **Managed hosts carrying iroh.** Cloudflare Containers have no UDP, and Fly Machines cannot carry QUIC or be woken by UDP. Either one would leave iroh relay-only.
- **Chord as the bridge's always-on link.** Chord already carries the clients, and its link works inside a Durable Object.
  - Rejected because an open Chord link keeps the object awake. Chord's host runs a heartbeat timer whenever it has any link (`host/host.ts`, 1.8.0). With a link open and no traffic, the object never hibernated. A plain hibernatable socket let the object hibernate within 15 seconds idle.
  - Chord calls are also rejected when the link drops and are never resent, while laptop tools must survive drops.
- **Only `RemoteExecutionEnv`.** It gives full fidelity and streaming output, and it reuses pi-durable's coding tools. Rejected as the only way, because a call lives only as long as its link:
  - a drop, a bridge crash or an eviction fails the call in flight, and the laptop kills the command;
  - with no bridge connected, a call fails at once.

  A test run or a factory operation would be lost on any network blip.
- **Only parked calls.** They survive anything. Rejected as the only way, because:
  - they can't stream output;
  - we would rewrite reading and editing files, which pi-durable already does well through an environment.

## Consequences

- **The factory's `act` token never leaves the laptop.** The bridge holds it and proxies the API; the object never does.
- **Revoking a client takes up to one Access session.** A revoked service token, or an owner who logged out, keeps its open socket until its login expires. The Access app's session length sets that bound, and how often a busy bridge reconnects.
- **The remote environment must close when Otto is idle.** pi-env pings every 5 seconds on a timer, and any pending timer keeps a Durable Object awake, even an unreferenced one. While a run is going, the object is awake anyway.
- **A remote-environment call ends with its link.** A drop or eviction fails it, and the laptop kills its command, which may have partly run. The exception is a daemon that dies hard: then the command runs on, unseen.
- **A parked call's outcome is unknown only if it was sent and no result came back.** If it was never sent before its deadline, it certainly did not run. Parked calls don't stream their output.
- **The model has two ways to run a command on the laptop: `bash` and the parked command tool.** It picks by their descriptions, so they must say which one to use for long work. `bash` gets a short timeout, so a long command fails fast instead of hanging on the link.
- **We own a small protocol between the object and the bridge.** It covers parked requests, resends and duplicates. The bridge keeps a journal so it runs each request once. It also carries pi-env sessions, tagged by token.
- **The bridge ships the `pi-env` daemon for its own platform** (`localDaemon()`).
- **A watched Conversation keeps the object awake.** That is the price of live updates. So clients link when they show Otto and unlink when they stop:
  - the bridge links for the TUI when the TUI starts and unlinks when it exits;
  - the phone links in the foreground only;
  - digests and Needs you reach the phone as notifications, not over a link.
- **The TUI's view goes through the bridge, so it must show when the object can't be reached.** Otherwise it keeps showing the last values as if they were live.
- **The owner's laptop needs Node 26.5.1 or later**, for Chord's TUI launcher.
- **`pi-durable`, `pi-env` and Chord are experimental, so their versions are pinned.**
- **When to revisit:**
  - move long work to the remote environment too, once pi-env's exec jobs survive a dropped connection (keyed exec);
  - consider iroh once `pi-env` ships its iroh bridge;
  - let Chord carry the bridge's link too, if its host stops ticking while its links are idle.

  The core never imports its host, so moving means writing a new host adapter, not rewriting Otto.
