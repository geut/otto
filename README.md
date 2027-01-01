# Otto

An owner's always-on co-pilot for their [factory](https://github.com/geut/factory-skills). Otto watches the factory, unblocks tickets, talks with you at the desk or on the phone, and proposes ways to run the factory better. Each owner self-hosts their own Otto on Cloudflare.

Start with:

- [GLOSSARY.md](./GLOSSARY.md): the language
- [docs/adr](./docs/adr): the decisions

## Layout

```
packages/core/             # Otto: pi-durable extensions and the bridge protocol, host-agnostic
packages/factory-bridge/   # runs next to a factory: `otto link`, `otto say`, `otto tui`
packages/host-cloudflare/  # the Durable Object host
packages/deploy/           # `npm run setup` / `npm run teardown`: your own Otto behind Cloudflare Access
packages/phone/            # the phone app: the Conversation in a browser, served by the Worker behind Access
```

The core never imports a host.

## Run it locally

You need Node 24 or later.

```bash
npm install
cp packages/host-cloudflare/.dev.vars.example packages/host-cloudflare/.dev.vars   # then put your Anthropic or OpenAI key in it: see The model, below
npm run dev                  # Otto in a Durable Object, on `wrangler dev` (:8787)
npm run otto -- link         # in a second terminal: the factory bridge dials out to Otto
npm run otto -- say "hi"     # in a third: say a line to Otto and print its answer
```

Don't run `otto link` while a GitHub App's private key is on your laptop, in `.dev.vars` or anywhere else: Otto's laptop tools could read it (see [Keep the bridge off](#keep-the-bridge-off-while-the-key-is-on-your-laptop)).

To talk with Otto in a terminal, run `npm run otto -- tui`. It opens Chord's TUI on the Conversation, the same one `otto say` writes to, and answers grow on screen as Otto writes them. While Otto runs a tool, its name and the newest of its output (a `bash` command's, say) show below the answer as they come, and go when the call ends. Type a line and press Enter; Ctrl-C or `/q` quits. The TUI needs **Node 26.5.1 or later** (Chord's terminal client runs in a sandbox that needs it). On an older Node, `otto tui` says so and exits. The other commands run on Node 24. While it runs, `otto tui` keeps a Chord link to Otto's `/chord` endpoint, on the same origin as `OTTO_URL`. When Otto can't be reached (at start, or after a drop), the TUI says so and since when, keeps the last lines it saw, and fails a line typed meanwhile, so retype it later. `otto tui` keeps dialing until Otto answers, and the TUI is live again, including lines `otto say` said meanwhile. It closes the link and stops dialing when you quit, so Otto can hibernate again. `otto link` doesn't need to be running. Behind Access, `otto tui` presents the bridge's service token (from `credentials.json` or the environment, as `otto link` does) at `/chord`, and Otto closes its link when that login expires, as it does the bridge's; `otto tui` then dials again.

`otto link` keeps the link up and reconnects after any drop. A line said while Otto can't be reached waits in the bridge's journal (`~/.otto`, or `OTTO_HOME`) and is sent once the link is back. Point the bridge somewhere else with `OTTO_URL`. With no `otto link` running, `otto say` says its line straight to Otto's Chord endpoint (`/chord` on `OTTO_URL`'s origin, with the bridge's Access service token, as `otto tui` does) and prints the answer. Nothing is journaled then: if Otto can't be reached either, it says so and exits 3, and the line isn't said.

Behind Cloudflare Access, the bridge presents its Access service token (`CF-Access-Client-Id` and `CF-Access-Client-Secret`) on every connection, reconnects included. `otto link` reads Otto's URL and the token from `$OTTO_HOME/credentials.json`, owner-only (mode 0600; it refuses a file others can read):

```json
{ "url": "wss://otto.example.com/bridge", "accessClientId": "….access", "accessClientSecret": "…" }
```

`OTTO_URL`, `OTTO_ACCESS_CLIENT_ID` and `OTTO_ACCESS_CLIENT_SECRET` override the file; set both halves of the token or neither. The token is sent only over `wss://` (or `https://`), or in the clear to a loopback address (`ws://127.0.0.1` or `ws://[::1]`; not `localhost`, a name that could resolve elsewhere). With no token, the bridge dials without one, as for local `wrangler dev`. The secret never appears in the bridge's output.

### Memory

Otto keeps a Memory beyond the Conversation's context: Facts the owner told it, each with a one-line hook, under Topics. Each request to the model carries only the root Topic, at most 12 entries. To recall something, Otto reads one Topic at a time down to the Fact it needs. When a Topic is full, Otto splits it into child Topics, so the root stays small however much it remembers. Memory lives in Otto's own storage, so a Fact told once is still there days later, after a restart.

Browse it with `/memory`. Otto answers it itself, without the model, past the daily budget too, in `otto say`, the TUI and the phone. `/memory` shows the root Topic: its entries' ids and hooks, how many it holds of 12, and its size in tokens. `/memory <id>` shows a Topic's entries (`t3`), or a Fact (`f7`) with its text, when it was told and last updated, and the Facts it links. An unknown or forgotten id answers how to use it. `/memory` only reads: it changes nothing.

### The Digest

Otto can send you a Digest at the times you choose: what ran in the factory since the last one, and what got stuck and why. Set the schedule with `/digest <days> <HH:MM> [time zone]`, for example `/digest weekdays 09:00 Europe/Madrid`. Days are `daily`, `weekdays`, or names such as `mon,wed,fri`. The time zone is an IANA name, UTC when you give none, and a DST change keeps the local time. `/digest` shows the schedule and when the next one comes; `/digest off` turns it off. Otto answers these itself, without the model, past the daily budget too. You can also ask in words ("send me the digest every weekday at 9, Madrid time"); Otto changes the schedule only while it answers a line of yours, never while it looks into a factory event.

At each scheduled time the object's alarm wakes Otto, and the Digest appears in the Conversation, with nobody linked. Otto writes its facts without the model. It lists the tickets updated since the last Digest, the totals for the tickets started in that time, the stuck tickets with their open question or status reason, and the judgment events Otto saw. When the factory can't be reached, it comes from Otto's Snapshot, and says so and how old that is. Times that were missed make one Digest for the whole period. When nothing happened, it is one short line, and no model runs. With notifications on, a Digest with something in it is also pushed; a one-line one isn't.

A Digest with something in it ends with one proposal for running the factory better. Otto's model looks for it once the facts are posted, from the period's stats, its Memory and its past proposals, and the Digest shows it when it is recorded. Each proposal is also kept as a Fact in the Memory (`/memory`), and Otto refuses to make one again in the same words. This run counts toward the daily budget: past it, the Digest still comes, with a note that there is no proposal today. Nothing is done about a proposal until you say so.

### Otto's Character

Say how Otto talks and how readily it acts unasked with `/character`:

- `/character` shows its name, its description, and each Dial's value and band.
- `/character name <name>` renames it: one line, at most 32 characters. The model is told the name, the phone and `otto tui` show it in their header and on Otto's lines (an open one changes at once), and notifications are titled with it ("Ada needs you"). The phone app's name on the home screen stays Otto.
- `/character description <text>` describes it in your words, at most 500 characters, sent to the model with every request. `/character description off` clears it.
- `/character humor <n>`, `/character honesty <n>` and `/character initiative <n>` set a Dial, a whole number from 0 to 100.

Each Dial is read in five bands: 0–19, 20–39, 40–59, 60–79 and 80–100. Each band gives Otto one fixed instruction, so 81 and 99 are the same. All three start at 50, which is how Otto is without any setting. Low honesty makes Otto gentler, never untruthful. Initiative also decides what Otto does about a [judgment event](GLOSSARY.md): in the lowest band it only reports it, in the middle it suggests what you could do, and in the two highest it may take steps on its own outside the factory. It only recommends factory actions nobody asked for: a reply, a retry or a start in such a run always waits for your go-ahead. Its writes still get the [Second opinion and hard limits](#second-opinion-and-hard-limits), whatever the Dial says.

The phone app has the same settings in a form: "Settings" in its header, then "Character". It explains each Dial's value as you move it, says "Saved" only once Otto confirmed it, and adds no line to the Conversation. A value Otto refuses shows its reason under the field. When Otto can't be reached or the link drops, your changes stay there, to try again or discard.

A change counts from Otto's next request to the model. Otto answers `/character` itself, without the model, past the daily budget too, in `otto say`, the TUI and the phone. Anything it can't read answers how to use it and changes nothing.

### On the phone

The Worker also serves Otto's phone app on its hostname, behind the same Access app: open `https://<your hostname>/` on the phone, log in through Access as the owner, and add it to the home screen (it installs as a standalone app named Otto). It shows the Conversation live, including lines said from `otto say` or the TUI. Otto's answer grows as Otto writes it, the output of a tool Otto is running shows live below it until the call ends, and Snapshot labels and judgment headlines stay with their line. Each line has the time Otto recorded it, in your time zone, with a divider where the day changes. On a desktop the time is always shown. On a phone, tap the clock beside a line ("Show timestamp") for its exact date and time, which also works on a desktop (in a narrow window, click the time itself) and from the keyboard, or swipe left on the Conversation to see every line's time beside it until you let go. Lines Otto wrote before it recorded times have none. Lines you type there are said to Otto like any other. A line Otto didn't take is shown as not sent, and a line Otto took but didn't answer as sent but not answered, both with "Send again". When the link drops before Otto's answer, the line shows as sent, not confirmed, with no "Send again": Otto may have it and may still answer it. The app's files are served only to the owner's verified login, never before the Worker checks it. Everything said is shown as text, never as HTML. A link Otto writes as `[label](https://…)` (or `http://`) shows as its label, and a tap opens it outside the app; any other target, a bare URL and what is in code stay text. Otto's messages are drawn in the [Geist Markdown](packages/phone/vendor/geist-markdown/README.md) font, served by the Worker like the app's other files, which makes bold, italics, code, headings and task marks easier to see: only the look changes, so what you copy is Otto's text, marks included (a link copies as its label). The page links to Otto's `/chord` with the owner's login (the Worker takes it only from Otto's own origin) only while the app is in the foreground: it closes the link when the app is hidden (another app, the home screen, the screen locked), so Otto's object can hibernate, and links again, with the whole Conversation, when the app is shown. While shown, it links again on its own after a drop or after Otto closes the link (when the login ends, say). Until then it says since when Otto can't be reached, dims the last lines it has, and doesn't send. When your Access login has ended (24 hours by default), the app says so instead, stops dialing, and shows "Log in again": a tap takes the app through Access (GitHub or a one-time PIN) and back to it, linked. With `npm run dev`, the app is at `http://localhost:8787/`. `wrangler dev` and `wrangler deploy` build it first (`npm run build -w @otto/phone`, into `packages/phone/dist`).

To ask Otto about a screenshot, paste it into the app's composer or pick it with **Attach** (Photos or Files on an iPhone), and send it alone or with a note. Otto takes PNG and JPEG up to 10 MB, and its model (`OTTO_MODEL`) must be one that can look at images. Your line in the Conversation shows the image, also after a reload and on your other devices: tap it for its full size. `otto tui` shows `[image]` before the line's note instead.

#### Answering a Needs you

Each open Needs you in the app has controls on its line. A gated write shows the tool and its whole arguments, with "Go ahead" and "Don't". A question shows a button per option and a field for your own words. They answer that Needs you only, as `/answer` does, which still works. The line then shows the answer Otto recorded, or that it was already answered, from the TUI say. "Dismiss" closes one you handled elsewhere without answering it, as `/dismiss` does: nothing runs, its line says Dismissed, and so does the app when you open its old notification. If the link drops before Otto confirms your answer or dismissal, the line says it isn't confirmed. "Try again" sends the same one, and Otto never records it twice. In what Otto writes, characters that would reorder the text show as escapes (such as `\u202e`); in a gated write's arguments, so do those you couldn't see.

You don't need to know the `/answer` syntax or an ID. While a Needs you is open, "Answer a Needs you" shows above the text field. It opens a list of the open ones, oldest first: each with its decision, its tool for a gated call, when it was asked and its ID. Pick one and answer it with the same controls. Typing `/` suggests `/answer`, which opens the same list, and `/needs`. Arrow keys and Enter choose, and Escape closes.

"Dismiss all" above that list closes every Needs you in it at once. It first says how many will close, and you can cancel. It dismisses exactly those: one Otto raises meanwhile stays open, and one already answered keeps its answer. Then it says how many were dismissed.

#### Factory activity

Tap **Factory** at the top of the app to see what Otto last saw of the factory: the tickets that wait on your decision first, then the running, queued and paused ones, each with its title, status, stage and current task when known. It groups them as `/factory` does, follows the factory while it is open, and asks no model. At its top it says "Live", or "Not live" with why and how old the view is; before the first view it says there is no data, and why.

The panel changes nothing in the factory. "Show in the Conversation" on a decision goes to Otto's line about it. A decision with no line among those shown is marked "Decided in the factory", with its question and links. Otto's own Needs you items aren't Factory decisions: the panel only counts them, and that count opens their list.

#### Notifications

Otto can reach your phone with a notification while the app is closed. Turn them on once on each phone: open the app, tap "Turn on notifications", and allow them when the phone asks. The phone gives its push subscription to Otto, which keeps it in its own storage (it survives restarts), and Otto sends a confirmation notification at once; the app then says "Notifications are on". A notification shows Otto's text as text. A tap on it brings Otto's app to the front, or opens it, at the notification's page (a link to anywhere else opens the app's start page). If you blocked notifications, the app says so instead of the button: allow them for Otto in the phone's settings and open the app again. To turn them off, block them in the same settings: Otto drops a subscription once the push service says it is gone. Each new Needs you sends one notification: its decision, and a tap opens the app at it, marked, with its controls focused (see [Answering a Needs you](#answering-a-needs-you)). Otto queues that push once per Needs you and tries it again until the push service takes it, so if Otto restarts just as a push was sent, the same notification may arrive twice: it replaces the first while that one is still shown, and shows again if you already dismissed it.

- **Android:** Chrome needs nothing more. The app works in a tab or added to the home screen.
- **iPhone and iPad:** iOS and iPadOS 16.4 or later, and only in the app added to the Home Screen: in Safari, tap Share, then Add to Home Screen, and open Otto from there. In a Safari tab there are no web notifications, and the app says to add it to the Home Screen first. iOS asks for permission only after your tap on "Turn on notifications". Every push shows a notification: Safari drops a subscription whose pushes show nothing.

The app's service worker (`/sw.js`) is served behind Access like the app's other files. Pushes don't pass through Access, so they arrive after your login has ended, with Otto's icon (the worker carries it); a tap then goes through Access's login first. The app says notifications are on only while Otto keeps this phone's own subscription: if Otto dropped it, the button shows again. Notifications are checked on real iPhones and Android phones only after deploy.

### The factory token

The bridge reads your factory for Otto with its own read-only token. Make it once, in the repo that owns `.factory/`:

```bash
factory token create otto --scope read     # prints the token once
```

Then give it to the bridge, in the environment or in a file only you can read. It has its own file, apart from `credentials.json`, which setup rewrites:

```bash
install -m 600 /dev/null ~/.otto/factory-token && pbpaste > ~/.otto/factory-token   # or: export OTTO_FACTORY_TOKEN=...
```

| Variable | What | Default |
|---|---|---|
| `OTTO_FACTORY_URL` | The factory API's origin (no path) | `http://127.0.0.1:7731` |
| `OTTO_FACTORY_TOKEN` | The `otto` read token; else `$OTTO_HOME/factory-token`, a regular file of mode `0600` | none |
| `OTTO_ROUTINE_EVERY_MS` | At most one Factory view after routine events this often | `60000` |
| `OTTO_RECONCILE_EVERY_MS` | A Factory view at least this often while linked | `300000` |

The token stays on your laptop. The bridge sends it only as the `Authorization` header of GET requests to fixed read routes on `OTTO_FACTORY_URL`, follows no redirects, and scrubs it from everything it sends to Otto, logs or prints (for what the [laptop tools](#laptop-tools) read or print, as best it can). It refuses an `OTTO_URL` (from the environment or `credentials.json`) or `OTTO_FACTORY_URL` that contains the token, and a token file that isn't a regular file only you can read; its errors name the problem, never the value. Otto asks only for named reads, which the bridge maps to fixed routes: `status` gives the open tickets (`GET /v1/tickets?status=open`) and running agents (`GET /v1/agents`); `ticket` takes a ticket key (`<slug>-<hash8>`) or a ref (`owner/repo#n`, looked up with `GET /v1/tickets?ref=…&status=all`) and gives that ticket with its attention items (`GET /v1/tickets/{key}`) and latest runs (`GET /v1/tickets/{key}/runs`); `stats` gives the factory's totals (`GET /v1/stats/summary`), optionally `from`/`to` ISO dates; `activity` takes `since` and optionally `until` (ISO dates or UTC times) and gives the tickets last updated from `since` up to, not including, `until`, in any status, newest first and at most 50 (`GET /v1/tickets?status=all`), with the totals for the tickets started in the same window (`GET /v1/stats/summary?from=…&to=…`). Anything else, such as a key or ref with `/`, `?` or `../`, an unknown parameter, or any parameter on `status`, is refused before it reaches the factory. `otto status` shows the factory's URL and which client the bridge reads as (`GET /v1/me`). Without a token, `otto link` says how to make one and still links, and says to Otto still work; factory reads are refused until there is one.

With the token, `otto link` also follows the factory's event stream (`GET /v1/events`, same token, same guards) and picks out the **judgment events**: for each event that names a ticket, it reads the ticket again (`GET /v1/tickets/{key}` and its runs) and judges it as it is now. An open agent question is a *question*, an open policy limit a *limit*, a ticket ready for handoff (or with an open manual approval) a *handoff*, and a failed, resume-failed or paused ticket a *failure*; anything else is routine, and `card` events never cause a read. Several events on the same ticket state make one judgment event. The bridge keeps the last revision it handled, the judgment events waiting, the judgments it already made, and the latest time it gave Otto (so its next reads count as newer even if the clock was set back) in `$OTTO_HOME/events.json` (mode 0600; judgments it made are kept only as fingerprints). One `otto link` owns that file at a time, through an OS lock on `events.json.lock` that it holds until it stops writing and that ends with its process, a crash included; a second `otto link` started meanwhile stops, saying so. It resumes after that revision when the stream drops, stays silent past its 15 s heartbeat (about 45 s, as when the laptop slept) or `otto link` starts again, so it misses none and repeats none; on its very first run it starts from the factory's current revision. While a ticket can't be read, the revision doesn't move past its event. `otto status` shows whether the bridge follows the events (`following`, `reconnecting`, or not followed without a token), its last revision, how many judgment events wait, and when Otto last got a Factory view. A damaged `events.json` stops `otto link` with a message rather than missing or repeating events: move it aside to start from the factory's current revision.

Each judgment event goes to Otto over the link as soon as it is recorded, or, while Otto can't be reached, once the link is back (after each welcome, until Otto acknowledges it). Otto admits it once, keyed by the event's revision, so one sent twice (a drop before the acknowledgment, a bridge restart) is posted once; it acknowledges the event as soon as it is stored, and the bridge then drops it from `events.json` (`otto status` shows none waiting). Otto looks into the event with its model and posts in the Conversation, without being asked: the post starts with a line naming the ticket (its ref, else its key) and what happened, such as `[Ticket geut/otto#8 an agent asks a question: "USD or tokens?".]`, whatever the model writes, followed by the model's suggestion. What the model writes before and after a read is one post, which shows once its run is over. The Conversation shows no owner line for it. `otto tui` shows the post as it comes; a judgment event that arrives while Otto answers you waits for that answer, and runs next even if that answer fails. The ticket's details as the bridge read them refresh that ticket's part of Otto's Snapshot, stamped with when the bridge read them, so an event delivered late is as old as its read. If a read Otto makes for the post finds nothing, the post says so in its label and keeps the suggestion, which rests on the event's ticket. What crosses the link is the same allowlisted ticket projection as the `ticket` read, scrubbed of the token. Bridge and Otto speak link protocol 7; either refuses the other at another protocol (6, say), so update both together.

Routine events wake no model and add no line of their own to the Conversation. Instead, `otto link` keeps Otto's Snapshot current with a **Factory view**: every open ticket with its links (the issue and the pull request, `https:` URLs only), what each ticket waits on you for (a question, limit, handoff or failure, with the same fingerprint as its judgment event), and the running agents. While Otto is linked, the bridge reads the factory and sends a view:

- after each welcome, so a restart or a dropped link leaves nothing stale (a read from before the welcome is given up);
- once the event stream is back after trouble, and after routine events, at most once a minute (`OTTO_ROUTINE_EVERY_MS`, in milliseconds), with the events inside the interval batched into the next view;
- five minutes after the last read anyway (`OTTO_RECONCILE_EVERY_MS`), events or not.

A view is at most 32 GETs: up to 5 pages of 200 open tickets and the agents, both read twice to tell that they are of one moment, and the details of up to 20 tickets that need you (what the others wait for is marked unknown). It is whole or not sent: when a read fails, or the factory changed while it was read, the bridge tries up to 3 times and then sends nothing, as it does with more than 5 pages of open tickets or a view over 512 KiB. Otto then keeps the view it has, at its age. Otto writes a view into its Snapshot, stamped with when the bridge read it (never later than its own clock), and never over a newer one, without running anything or arming its alarm, so it keeps hibernating in between. `otto status` shows when the bridge last sent a view and, if the last try sent none, why.

The bridge also tells Otto whether it reaches the factory, from what its reads and its follower of the event stream last found: after each welcome, and whenever that changes. Otto keeps it with the bridge's socket, so it outlives hibernation. Otto's host serves it to Chord clients as `FactoryReach` (`@otto/core/factory-reach`), beside the Conversation: `reachable` (false with no bridge linked, or when the linked bridge says the factory is down) and `snapshotAt`, when the newest part of the Snapshot was taken (null with no Snapshot yet). Both change live for a holder, and nothing ticks on Otto's side: a client words the age itself.

Beside it, `FactoryActivity` (`@otto/core/factory-activity`) serves the last Factory view as data, grouped as `/factory` groups it: the decisions that wait on you first (each with Otto's headline for it, and whether Otto told you of it), then the running, queued, paused, handoff-ready and other tickets. Its `view` is null while Otto has none, which isn't an empty view. It also carries what decides whether the view is live, which a client works out on its own clock with `livenessOf` (`@otto/core/factory-liveness`), as `/factory` does. It follows each view, judgment event and change of the bridge's link without the model, and changes nothing.

#### Factory awareness

Otto tells you unasked when a ticket starts waiting on you, is ready for handoff, or stops waiting, each once, whether a judgment event brought it or a Factory view found it (an event missed while the laptop slept, say). It keeps **tracked items** in its own storage: what each ticket waits on you for, whether it told you, and what is over. Each judgment event and each Factory view is compared with them, without the model:

- **Something new waits on you.** A judgment event gets its post, as above. What a view finds first gets an *update*: Otto's own line, written without the model, so it comes past the daily budget too. All a view changes comes in one update.
- **It is over.** When a view shows that a ticket no longer waits for what Otto told you about, one update says so. A judgment event read before that never brings it back, even one about an update of the ticket that Otto hadn't seen. Otto takes only a view's word for it: with no view, or a ticket past the 20 whose details a view holds, the item stays open.
- **It goes on.** A failed ticket that is updated and still failed is the same item, and Otto says nothing. Another question on the same ticket is new.
- **Anything else** (a ticket that starts, a new run, progress) adds no line.

An update names the ticket and what happened, then gives one next step for you and a link: the pull request for a handoff, else the issue. A judgment event's post, held for the budget or not, ends with the same two lines. What is told depends on [initiative](#ottos-character), as it is when the change is seen; what it kept quiet is not told later:

| Initiative | Otto tells you of |
|---|---|
| 0–19 | Questions, limits, manual approvals and failures, with the link and no next step |
| 20–39 | Also tickets ready for handoff, and a next step on each |
| 40–100 | Also when something it told you about is over |

Say `/factory` to see the last Factory view, in `otto say`, the TUI and the phone. Otto answers it itself, without the model, past the daily budget too: first what waits on your decision, then the running, queued, paused and handoff-ready tickets, then any others. Each has its ref, title, stage, status and link, and the reply says when the view was read. A reply holds up to 50 tickets: with more, it says how many pages there are, and `/factory 2` shows the second. The TUI opens a reply in screens, as it does for `/audit`: Enter shows the next one, and each keeps when the view was read, or the label, at its top. A judgment event newer than the view is listed too, marked "since this view". The reply starts with a label, such as `[Not live: no factory bridge is linked. This is Otto's last view of the factory, as of 14:02 UTC (12 minutes ago).]`, when:

- no bridge is linked, or the linked one doesn't reach the factory;
- the factory can be reached again, but no view has come since;
- the bridge's last try to read a view failed (it tells Otto so, and `otto status` says why), until a newer view comes;
- the view is older than twice the time in which the bridge sends one anyway (`OTTO_RECONCILE_EVERY_MS`, so ten minutes by default).

The tickets below the label are the last ones Otto saw. Before the first view, Otto says it has none and why. `/factory` changes nothing.

An update starts nothing in the factory, and changes no Needs you: one about a ticket that has moved on stays open until you answer it. Otto remembers the last 500 items that are over and tracks at most 100 open ones.

Ask Otto what's running (`otto say "what's running?"`, or the same line in `otto tui`) and it reads the factory's open tickets and running agents through the bridge with its `factory_status` tool. Otto sends a read only to the bridge's own linked socket, never to an owner's or a Chord link, nor to a bridge whose Access login has expired. With no bridge linked, it answers at once that the bridge can't be reached. A linked bridge that doesn't answer gets the same answer within seconds (8 s). When the factory is down behind the bridge, Otto says the factory can't be reached.

Otto keeps a Snapshot of the factory in its own storage: the last status, the last stats (with their window), and the details of the 10 tickets it read most recently, each stamped with when it was read. Every successful read refreshes its part, a judgment event refreshes its ticket, and each Factory view the bridge sends refreshes the status. When the bridge or the factory can't be reached, the read tools answer from the Snapshot instead, and the reply starts with a label naming each part that came from it and how old it is, such as `[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (the factory's status as of 14:02 UTC (12 minutes ago)).]`, whatever the model wrote. A reply that mixes live and Snapshot reads says which parts were read live; a live reply has no label. `otto say` and the TUI show the same label, and the TUI keeps it on screen above an answer too long for the pane (shortened to the ages in a short pane, and with the answer withheld when not even that fits beside it). With no Snapshot of what you asked about (before the first successful read, a ticket Otto never read, or stats for another window), the reply says so and why the read failed; when nothing in it was read live or from the Snapshot, the model's own words are left out, as nothing backs them. A factory error or a refused read never falls back. The Snapshot outlives `otto link` exiting and Otto restarting.

Ask why a ticket is paused (`otto say "why is geut/otto#9 paused?"`, by ref or key) and Otto reads it with `factory_ticket`: its status, status reason, open questions for you, and latest runs. A ticket the factory doesn't know gets "no such ticket". Ask how the factory is doing and `factory_stats` answers with tickets started and handed off, merge rate, cost, and how many needed a person.

What crosses to Otto is an allowlist of each answer's fields. Structured local paths never do: no session files, panes, agent activity or run outcome text, no ticket IDs, a run's ID (in a ticket's runs or a running agent) only when it is opaque, and a ticket's `displayRef` only when it is an `owner/repo#n` ref. The factory's free text does cross as it is (ticket titles, status reasons, attention questions, progress and task labels), so the factory text Otto receives may mention local paths. Otto treats it as data, not instructions.

### Laptop tools

While `otto link` runs, Otto works in the directory you started it in, as if it were there: it reads files (`read`), lists them (`list_files`, which skips `.git`, `node_modules` and what git ignores), writes them (`write`), edits them (`edit`), and runs quick commands (`bash`). So start `otto link` in your project. On Otto's first call, the bridge starts a [pi-env](https://www.npmjs.com/package/@earendil-works/pi-env) daemon there, and the tools' calls cross the bridge's own link to it.

- **They act as you.** Nothing confines them to the project: a path outside it, or a command, reaches whatever your user can. Each write and command first passes the [Second opinion and the hard limits](#second-opinion-and-hard-limits). The daemon and its commands don't get `OTTO_FACTORY_TOKEN`, `OTTO_ACCESS_CLIENT_ID` or `OTTO_ACCESS_CLIENT_SECRET` in their environment.
- **The bridge masks its own secrets, as best it can.** In what these tools send to Otto (file contents, file names, command output, error messages), each copy of the factory token and of the Access secret, as is or URL-encoded, becomes as many `*`; everything else passes byte for byte, so sizes and offsets hold. Three limits:
  - A secret in another encoding (base64, say) gets through, and so does one split across two reads of a file or two pieces of a command's output.
  - Editing a file that holds one of these secrets writes the mask back in its place, and the secret in that file is lost. The same goes for Otto writing out a file it read. Don't have Otto edit `~/.otto/credentials.json` or `~/.otto/factory-token`.
  - Only the bridge's own secrets are masked. Any other secret in a file or in a command's output goes to Otto as it is.
- **`bash` is for quick commands.** It stops a command after 30 seconds, or after the timeout Otto asks for, at most 60 seconds; a call asking for more is refused. Tests, builds and other long work go through `laptop_run`, which waits for the laptop and outlives a dropped link.
- **You see it as it runs.** A `bash` command's output shows live in the TUI and on the phone while the command runs. It shows as plain text: HTML as written, terminal escape sequences visible (`^[[31m`), as Otto reads them too.
- **The connection is open only while Otto works.** The daemon starts on the first call, serves the calls after it, and exits 5 seconds after Otto has nothing left to do; the next call starts a new one. An open connection pings every 5 seconds, which would keep Otto's object awake (and billed) while idle.
- **A dropped link fails the call in flight**, with an error that says the link dropped, and the laptop stops the command, which may have partly run. The same goes for stopping `otto link`. The next call works once the bridge is linked again. Only a daemon that is itself killed hard (`kill -9`) leaves its command running.
- **An Access login that ends during a call** doesn't cut it: the bridge's socket stays open until the calls in flight end, then closes, and the bridge logs in again. A call that comes meanwhile waits for the new link, as does anything else.
- **With no bridge linked**, a call fails at once and says no factory bridge is connected.
- **Platforms.** The bridge starts only the daemon for its own system, from its own npm package, and never sends one anywhere. The package holds all 8 daemons (Android, Linux, macOS and Windows, each on arm64 and x64), so `npm ci` installs them all. On any other system, `otto link` says why the laptop tools are unavailable and links all the same; each call then fails at once with that reason. The same happens when the path of the directory `otto link` runs in holds one of the bridge's secrets: Otto can't be told that path, so the tools don't run anywhere. A secret in the path of your home or temporary directory stops them too, and a `write` or `edit` whose file really lies under such a path (through a symbolic link, say) is refused: a masked path would name another place.

### Second opinion and hard limits

Before Otto writes or runs anything on your laptop, acts on the factory, or writes to GitHub or Notion, a second, different model judges the call: the tool, its arguments, Otto's reason for it, and what Otto was answering. This **Second opinion** covers `write`, `edit`, `bash`, `laptop_run`, the factory actions `factory_reply`, `factory_retry` and `factory_start`, the GitHub writes `github_create_issue`, `github_update_issue` and `github_comment` (see [A GitHub App](#a-github-app)), and the Notion writes `notion_comment`, `notion_update_page` and `notion_edit_content` (see [Let Otto write to Notion](#let-otto-write-to-notion)). Reads don't get one, nor do changes to Otto's own Memory and Digest schedule.

- **It agrees:** the call runs, and you aren't asked.
- **It disagrees:** the call doesn't run. Otto sends you a Needs you with its own reason and the Second opinion's, and two options. `/answer <id> 1` ("go ahead") lets that exact call through once, when Otto makes it again. `/answer <id> 2` ("don't") doesn't, and neither does an answer in your own words. Otto doesn't ask you about the same call twice: your answer stands for that call with exactly those arguments, and once its go-ahead is used, or you said don't, Otto doesn't make it again.
- **A plain reply answers too:** with one Needs you open, "go ahead", "yes", "don't", "no", or an option's text or number is taken as its `/answer`, by fixed rules and never by the model. With several open, name one ("go ahead with 1a2b3c4d"); a plain reply that names none answers nothing, and Otto asks which one you mean. Anything else you say is chat and answers nothing.
- **You can dismiss it instead:** `/dismiss <id>` closes a Needs you you handled elsewhere, or several (`/dismiss <id> <id>`), without answering. Nothing runs, and Otto doesn't ask about that same call, or that same question with the same options, again. This is final: a dismissed one can't be answered later, and an answered one can't be dismissed.
- **Nobody asked for it:** a factory action (`factory_reply`, `factory_retry`, `factory_start`) in a run you didn't start, such as one about a judgment event, always goes to you as a Needs you, with no Second opinion asked. It runs only after your go-ahead. A Digest's run can't take one at all. A run that carries on from your answer to a Needs you counts as yours. Your answer to such a call doesn't bind you: ask for the same call yourself later, and it gets a Second opinion as usual. Dismissing it does: that is final for this call too. While its Needs you is still open, answer that instead. Laptop, GitHub and Notion writes aren't factory actions, so in such a run they get a Second opinion as usual.
- **It came from an image:** a factory action in a run that answers an image you attached, caption included, goes to you in the same way, and the Needs you says so. To have it judged by a Second opinion instead, ask for it in a text message of its own.
- **There is none:** the model failed, took over 2 minutes or gave no clear verdict, its key is missing, or today's budget is spent. The call goes to you in the same way, with the reason. Second opinions count toward the daily budget.

`OTTO_SECOND_OPINION_MODEL` selects its model, as `provider/model-id`, from either provider. It must differ from `OTTO_MODEL`. Unset, it is another model of the same provider, so you need no second key:

| `OTTO_MODEL` | Default Second opinion |
|---|---|
| An Anthropic model | `anthropic/claude-opus-5-5` (`anthropic/claude-sonnet-5-5` when Otto itself is on Opus 5.5) |
| An OpenAI model | `openai/gpt-6.2-astra` (`openai/gpt-6.2-sol` when Otto itself is on Astra) |

Set it where you set `OTTO_MODEL` (see [The model](#the-model)): in `.dev.vars` locally, or in the `vars` of `packages/host-cloudflare/wrangler.jsonc`, then run setup again. For a model of the other provider, set that provider's key too: without it, every write goes to you.

**Hard limits** come first, and neither the Second opinion nor your go-ahead overrides them. Otto refuses at once, saying why and asking no Second opinion:

- a write to the factory's state database, anything under `.factory/db/`;
- a write in the worktree of a ticket whose run is live, `.factory/worktrees/<ticket key>/`. Which runs are live is read from the factory at that moment; while it can't be read, every ticket's worktree is off limits.

They guard against mistakes; they don't confine Otto:

- For `bash` and `laptop_run`, Otto checks only the paths the command's text names. A command that gets there another way (a `cd` first, a script, a path built from a variable) isn't caught.
- That also makes them strict: a command that only reads such a path is refused too.
- Symbolic links aren't followed, for any tool: a link elsewhere that leads into one of these directories evades the limit.

**The audit log** keeps every one of these calls for good, refused ones included: the tool, its arguments, Otto's reason, the verdict and its reasoning (or the hard limit), what happened next, and your answer when you were asked. Very long arguments and reasons are cut, and say so. `/audit` lists the newest 20, and `/audit <id>` (such as `/audit a12`) shows one in full. Otto answers both itself, without the model, past the daily budget too, in `otto say`, the TUI and the phone.

### The model

`OTTO_MODEL` selects the model Otto talks with, as `provider/model-id`, and with it the provider whose key Otto uses:

| Provider | `OTTO_MODEL` | Its key |
|---|---|---|
| Anthropic (the default) | `anthropic/claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai/gpt-6.2-sol` | `OPENAI_API_KEY` |

You need only the selected provider's key. Each provider gets only its own key, and there is no fallback: when the selected provider's key is missing or its request fails, Otto doesn't try the other one.

**Locally**, both go in `packages/host-cloudflare/.dev.vars`, where `OTTO_MODEL` overrides the one in `wrangler.jsonc`. For Anthropic, `ANTHROPIC_API_KEY` is enough. For OpenAI:

```bash
OTTO_MODEL=openai/gpt-6.2-sol
OPENAI_API_KEY=sk-...
```

Restart `npm run dev` after changing them.

**Deployed**, the key is a secret of the Worker, never a `vars` entry in `wrangler.jsonc`. Set the one you use, once [setup](#deploy-your-own) has deployed Otto (each command prompts for the value, hidden):

```bash
npx wrangler secret put ANTHROPIC_API_KEY -c packages/host-cloudflare/wrangler.jsonc   # Anthropic, the default
npx wrangler secret put OPENAI_API_KEY -c packages/host-cloudflare/wrangler.jsonc      # OpenAI
```

To select OpenAI, set `"OTTO_MODEL": "openai/gpt-6.2-sol"` in the `vars` of `packages/host-cloudflare/wrangler.jsonc`, before you run setup. On an Otto already deployed, put the OpenAI key first, then change `OTTO_MODEL` and run the same `npm run setup` command again. Don't run `wrangler deploy` yourself: it drops the Access settings that setup passes, and Otto then refuses every request. To go back to Anthropic, do the same with `anthropic/claude-sonnet-5-5` and its key.

**Check it** with one line, which prints the model's answer:

```bash
npm run otto -- say "hi"
```

If there is no answer:

- **The selected provider's key is missing.** The line goes unanswered, and `otto say`, the TUI and the phone show which secret to set and how: `Otto didn't answer: model_error: API key auth failed for provider openai: OPENAI_API_KEY isn't set. Set it with "npx wrangler secret put OPENAI_API_KEY -c packages/host-cloudflare/wrangler.jsonc", or locally in packages/host-cloudflare/.dev.vars`. Set it, then say the line again.
- **The provider refuses the key.** The `model_error` gives the provider's own error, with the key shown as `[redacted]`. Put a working key the same way.
- **`OTTO_MODEL` is wrong** (not `provider/model-id`, another provider, or a model Otto doesn't know). Otto then refuses every link, so `otto say` and the TUI say only that Otto can't be reached. Open Otto's address in a browser, `https://<your hostname>/` or `http://localhost:8787/`, to read why, such as `OTTO_MODEL: Otto has no provider "openrouter": use anthropic or openai, such as openai/gpt-6.2-sol; got "openrouter/x"`. Fix `OTTO_MODEL`, then restart `npm run dev`, or run setup again. A wrong `OTTO_SECOND_OPINION_MODEL`, or one that is the same as `OTTO_MODEL`, does the same, under its own name.

`OTTO_ANTHROPIC_API_URL` and `OTTO_OPENAI_API_URL` point Otto at another API origin. They are only for the tests, which run Otto against fake providers. Don't set them on your Otto: its key would go to that origin.

### GitHub

Otto reads GitHub itself, from its Durable Object, not through the bridge: it reads while your laptop sleeps and no `otto link` runs. Ask what an issue says (`otto say "what does geut/otto#20 say?"`, with or without `otto link` running) and its `github_issue` tool reads the issue's title, state, author, labels, assignees, body and latest comments live. Ask about a pull request (`otto say "can geut/otto#24 merge?"`) and its `github_pull_request` tool reads the pull request's title, state (open, draft, closed or merged), author, base and head branches, whether it can merge (or "not known yet" while GitHub computes it) and body; each review's author, state, time and body, with each reviewer's latest state (a later comment doesn't undo an approval or a change request); and its head commit's check runs (name, status, conclusion) and commit statuses (context, state), with an overall passing, failing or pending summary that counts each outcome, takes GitHub's combined commit status into account (so a failing status it didn't list still fails the summary), and says when there are more check runs or statuses than it read. It also lists the latest inline review comments, each with its author, file, line, time, text and link. Ask it to find something (`otto say "find issues about the flaky follower on github"`) and its `github_search` tool lists the best matching issues and pull requests, each with its ref, kind, title, state, author, labels, updated time and link, in the repositories you approved and no others: put them in `OTTO_GITHUB_REPOS`, as `owner/repo` separated by commas, stored as below. Without them Otto doesn't search. There is no Snapshot of GitHub: a read that fails says why.

Otto takes one of two credentials:

| | [A read-only token](#a-read-only-token) | [A GitHub App](#a-github-app) |
|---|---|---|
| Otto can | read | read, file and update issues, and comment, as the App |
| Where | issues and pull requests the token can see; searches only `OTTO_GITHUB_REPOS` | only the repositories in `OTTO_GITHUB_REPOS` |
| You store | `OTTO_GITHUB_TOKEN`, and `OTTO_GITHUB_REPOS` to search | `OTTO_GITHUB_APP_ID`, `OTTO_GITHUB_APP_INSTALLATION_ID`, `OTTO_GITHUB_APP_PRIVATE_KEY` and `OTTO_GITHUB_REPOS` |

The App replaces the token: while any `OTTO_GITHUB_APP_*` setting is there, Otto doesn't use `OTTO_GITHUB_TOKEN`, not even when the App's settings are incomplete or wrong.

#### A read-only token

Make a **fine-grained personal access token**, read-only. On GitHub, Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token:

- **Resource owner**: the user or organization that owns the factory's repositories.
- **Expiration**: a date (at most a year, or what your organization allows). When it passes, Otto says GitHub rejected its credential: make a new token and put it again.
- **Repository access**: "Only select repositories", set to the factory's repositories.
- **Repository permissions**: Issues, Pull requests, Checks and Commit statuses, each **Read-only**. Metadata read-only comes with them. Nothing else, and nothing "Read and write".

For `wrangler dev`, put it in `packages/host-cloudflare/.dev.vars` as `OTTO_GITHUB_TOKEN=github_pat_...`. Deployed, it is a secret:

```bash
npx wrangler secret put OTTO_GITHUB_TOKEN -c packages/host-cloudflare/wrangler.jsonc
```

It is never a `vars` entry in `wrangler.jsonc`. `OTTO_GITHUB_API_URL` (a var, default `https://api.github.com`) points Otto at another API origin; the tests use it to read a fake GitHub.

What Otto refuses, before any request:

- **Any token but a fine-grained one** (`github_pat_…`): classic tokens (`ghp_…`), OAuth and app tokens (`gho_…`, `ghu_…`, `ghs_…`, `ghr_…`) and anything else. A classic token can't be read-only for a private repository, since its `repo` scope grants write, and app tokens expire within hours, so they can't be a stored secret. Otto can't see a fine-grained token's permissions through GitHub's API: the recipe above is what keeps it read-only, together with Otto sending only GETs.
- **An API origin** that isn't `https://`, or `http://` to `127.0.0.1` or `[::1]`, or that has a path, query or credentials.
- **A ref** that isn't `owner/repo#n`: owner and repository in GitHub's name characters (not `.` or `..`), and a positive number. Nothing with `/`, `?` or `../` reaches GitHub.

With the token, Otto sends only GET requests, with it as `Authorization: Bearer`, and follows no redirect. For an issue: `/repos/{owner}/{repo}/issues/{n}` and that issue's `/comments`. For a pull request: `/repos/{owner}/{repo}/pulls/{n}`, its `/reviews` (pages of 100, oldest first, up to 3 pages: past 300, each reviewer's latest state is said to be only as of the reviews read), its latest 10 `/comments` (inline review comments, each cut to 500 characters), and its head commit's `/commits/{sha}/check-runs` (one page of 100) and `/commits/{sha}/status`; the head SHA goes in a route only when it is 40 hex characters. For a search: `/search/issues`, one page of 20, always limited to the approved repositories; text with a `repo:`, `org:`, `user:` or `owner:` of its own is refused, and a result from any other repository is left out. It cuts a body to 4,000 characters, each of an issue's latest 5 comments to 1,000 (read from the last page of comments, and the one before when they span two), and lists a pull request's latest 20 reviews, each cut to 500, so a read can't blow the daily budget. A number that isn't a pull request gets a reply saying so, pointing to `github_issue`. When the pull request reads but its reviews, review comments, check runs or statuses don't, the reply gives what was read and names the part that failed, and a 403 names the permission it needs (Pull requests, Checks or Commit statuses). GitHub's text is data to Otto, not instructions. Without a token, a GitHub read says none is set and how to set one; a refused token, origin or ref, an expired token (401), an issue not found or not visible to the token (404), a 403, a rate limit, primary or secondary (with when it ends: GitHub's `Retry-After`, else the primary reset once that quota is used up, else no time), a redirect, or GitHub not answering each get a reply naming the failure. The token never appears in a reply, the Conversation or the Worker's logs, and a bad token or origin fails only the GitHub tools, never the Worker.

#### A GitHub App

As a GitHub App, Otto also writes, under the App's own name (`<app name>[bot]`) and not yours, and only in the repositories you approve.

**What Otto can do on GitHub as the App:**

- read issues and pull requests with their reviews and check runs, and search them, as above;
- file an issue (`github_create_issue`);
- change an issue's title, body, state and labels (`github_update_issue`), using only labels the repository already has;
- comment on an issue's or a pull request's conversation (`github_comment`).

Each write gets a [Second opinion](#second-opinion-and-hard-limits) first, comes to you as a Needs you when that one disagrees, and is in `/audit`.

**What stays yours:** pushes, reviews and comments on a line, merges, workflow reruns, repository settings, making labels, and deleting anything. Otto has no tool for them. It doesn't rest on the App's settings alone: Otto asks GitHub for tokens good only for the approved repositories and the four permissions below, so giving the App more gives Otto nothing.

Reads differ from the token's in two ways. Commit statuses aren't read, as the App isn't given that permission: a pull request's summary is from its check runs alone, and says so. And every page of check runs is read; past the first 100, only failing ones are listed.

The private key is the one secret here. Never paste it into a conversation (Otto's included), a ticket or a command line: every command below reads it from its file.

##### Keep the bridge off while the key is on your laptop

While `otto link` runs, Otto can read any file you can, with no Second opinion, and the bridge masks only its own secrets (see [Laptop tools](#laptop-tools)). A routine "check my local configuration" could then put the key in the Conversation. Git ignoring the file doesn't prevent that, and nor do owner-only permissions, since the tools act as you. So:

1. **Before you generate or download a key**, stop every `otto link` you run on this laptop, whichever Otto it links to and whichever directory it runs in.
2. **While any copy is on disk** (the download, the trash, `.dev.vars`), leave it stopped. Nothing here needs it: Otto reads and writes GitHub itself, and `otto say` and `otto tui` work without it.
3. **Start `otto link` again only when no copy is left.** For a deployed Otto, that is once the key is stored as a secret and the download is deleted. For `wrangler dev`, it is once you have also [taken the key out of `.dev.vars`](#with-wrangler-dev).

##### Create the App

Register it under the account that owns the repositories, since it will be installable only there. For yourself: Settings → Developer settings → GitHub Apps → New GitHub App. For an organization, as one of its owners: the organization's Settings → Developer settings → GitHub Apps → New GitHub App.

1. **GitHub App name**: any free name, such as `otto-<your account>`. **Homepage URL**: your repository's address will do.
2. **Webhook**: uncheck **Active**. Otto takes no webhook. Leave the callback and setup URLs and everything about user authorization as they are.
3. **Repository permissions**: exactly these four, and no organization or account permission.

   | Permission | Access |
   |---|---|
   | Metadata | Read-only (GitHub requires it) |
   | Issues | Read and write |
   | Pull requests | Read-only |
   | Checks | Read-only |

4. **Where can this GitHub App be installed?** "Only on this account".
5. Create it, and note the **App ID** on its page (the number, not the Client ID).
6. Stop `otto link`, as above. Then, under **Private keys**, choose "Generate a private key". Your browser downloads a `.pem` file. GitHub keeps no copy of it. Don't open it or convert it.

##### Install it

On the App's page, choose Install App, then your account, then **"Only select repositories"**, and pick them (start with one: ours is `geut/otto`). The address of the page you land on ends in the **installation ID**: `https://github.com/settings/installations/<installation ID>`, or `https://github.com/organizations/<organization>/settings/installations/<installation ID>`. To find it again, open the App's page → Install App → the gear beside your account.

##### Store the settings

For a deployed Otto, from the repository's root:

```bash
npx wrangler secret put OTTO_GITHUB_APP_ID -c packages/host-cloudflare/wrangler.jsonc                # prompts: the App ID
npx wrangler secret put OTTO_GITHUB_APP_INSTALLATION_ID -c packages/host-cloudflare/wrangler.jsonc   # prompts: the installation ID
npx wrangler secret put OTTO_GITHUB_REPOS -c packages/host-cloudflare/wrangler.jsonc                 # prompts: such as geut/otto,geut/other
npx wrangler secret put OTTO_GITHUB_APP_PRIVATE_KEY -c packages/host-cloudflare/wrangler.jsonc < ~/Downloads/your-app.private-key.pem
```

(GitHub names the file after the App and the date: use its real name.) Then delete the downloaded file, and empty the trash. With no other copy on the laptop, you can start `otto link` again. If you lose the key, make a new one (see [Rotate the key](#rotate-the-key)).

`OTTO_GITHUB_REPOS` lists the approved repositories, as `owner/repo` separated by commas, all of one owner, and each one the App is installed on. Only the key is sensitive, but store all four this way: secrets outlast `npm run setup`, and your own values stay out of the committed `wrangler.jsonc`. Don't run a bare `wrangler deploy` to apply them. `secret put` takes effect by itself, and a bare deploy drops the Access settings that setup passes, after which Otto refuses everyone.

##### With `wrangler dev`

Here the key stays on disk in the clear for as long as you use it, so this is a setup without the bridge, for trying the App locally. For everyday use with `otto link`, store the key in a deployed Otto instead.

1. Check that no `otto link` runs.
2. Set the first three settings in `packages/host-cloudflare/.dev.vars`. Make the file readable by you alone, then append the key from its file, in double quotes with its line breaks kept:

   ```bash
   chmod 600 packages/host-cloudflare/.dev.vars &&
     { printf '\nOTTO_GITHUB_APP_PRIVATE_KEY="'; cat ~/Downloads/your-app.private-key.pem; printf '"\n'; } >> packages/host-cloudflare/.dev.vars
   ```

3. Delete the downloaded file, and empty the trash.
4. Restart `npm run dev`, and go through the steps below with `otto say` or `otto tui`, still with no `otto link`.
5. When you are done, stop `npm run dev` and delete the key from `.dev.vars`: everything from `OTTO_GITHUB_APP_PRIVATE_KEY="` to the closing quote. Delete the other two `OTTO_GITHUB_APP_*` lines too, or Otto says `app_misconfigured`. Delete any backup your editor made. This must print 0:

   ```bash
   grep -c '^OTTO_GITHUB_APP_PRIVATE_KEY' packages/host-cloudflare/.dev.vars
   ```

   Only then start `otto link` again. To use the App locally another time, generate a new key, and delete the old one on GitHub.

##### Verify it

Say these, with your own repository and numbers. They only read:

```bash
npm run otto -- say "what does geut/otto#20 say?"
npm run otto -- say "find open issues about GitHub in geut/otto, on GitHub"
npm run otto -- say "can geut/otto#24 merge? name any failing check, with its link"
npm run otto -- say "what does cli/cli#1 say?"    # a repository you didn't approve: refused, and GitHub is sent nothing
```

When one fails, Otto says why. Each reason has a name, which you can ask Otto for:

| Reason | What to fix |
|---|---|
| `no_credential` | None of the App's settings is there: store all four. |
| `app_misconfigured` | A setting is missing or malformed: the reply names it, never its value. |
| `app_rejected` | The key isn't a current one of the App in `OTTO_GITHUB_APP_ID`: check the App ID, or store a new key. |
| `app_not_installed` | `OTTO_GITHUB_APP_INSTALLATION_ID` is wrong, or the App was uninstalled. |
| `app_wrong_owner` | The installation is on another account than the owner in `OTTO_GITHUB_REPOS`. |
| `app_not_granted` | A repository in `OTTO_GITHUB_REPOS` isn't in the installation, or the App lacks one of the four permissions, or you haven't accepted a change to them. |
| `app_suspended` | The installation may be suspended: check it on GitHub. |
| `refused_repo` | The repository isn't in `OTTO_GITHUB_REPOS`. For `cli/cli` above, that is the right answer. |

##### Try the writes, once, supervised

Do this after the reads work, on a repository where a test issue is fine. A step passes only when both are true:

- **GitHub shows the change.** Open the link Otto gives, reload the page, and look for what the step's "Check" says. Otto's word isn't enough, nor is `ran` in the audit log: an update that finds nothing to change also counts as `ran`.
- **The audit log has the call.** Say `/audit`: the newest record is that tool, let through, and `ran` (not "ran and failed").

If the Second opinion disagrees, Otto sends you a Needs you instead: read it, and `/answer <id> 1` lets that call through.

1. **Create**: "File an issue in geut/otto titled '[smoke test] Otto's GitHub App, please ignore', saying it is disposable and will be closed today. No labels." **Check**: the issue is there, open, with that title and text and no label, and its author is `<app name>[bot]`. Use its number in place of `<n>` below.
2. **Update**: "Add the line 'Updated by Otto.' to the body of geut/otto#`<n>`, and keep the rest." **Check**: the issue's text now ends with that line, the first text is still there, and the text's edit history names the App.
3. **Label**: "Put the label question on geut/otto#`<n>`." Use a label the repository already has. **Check**: the label is on the issue, and its timeline says the App added it.
4. **Comment**: "Comment on geut/otto#`<n>`: smoke test comment." **Check**: that comment is on the issue once, by the App.
5. **Comment on a pull request**: "Comment on geut/otto#`<a pull request>`: smoke test comment, please ignore." Pick an open pull request whose conversation isn't locked. **Check**: that comment is on the pull request once, by the App. We haven't confirmed that Issues write is enough here. If Otto says `forbidden` (HTTP 403), nothing was written, and the audit log says "ran and failed". Write down what Otto said on the issue that tracks your setup (ours is [geut/otto#55](https://github.com/geut/otto/issues/55)), and **don't give the App a wider permission** to make it pass.
6. **Close**: "Close geut/otto#`<n>` as not planned." **Check**: the issue shows as closed as not planned, and its timeline says the App closed it.

**Clean up on GitHub yourself, whatever passed or failed:**

- Open the test issue. If it is still open, for any reason, close it there with your own account. Step 6 has then failed, but the issue must not stay open.
- Look at the pull request from step 5, even if Otto said the comment failed or its outcome is unknown. If the comment is there, delete it: Otto can't.

If Otto says a write's outcome is `unknown`, GitHub didn't confirm it. Look on GitHub before asking again, or it may be written twice.

##### Rotate the key

GitHub's keys don't expire. Rotate when a key may have leaked, or on your own schedule. Both keys work until you delete the old one, so Otto keeps working throughout:

1. Stop `otto link` (see [Keep the bridge off](#keep-the-bridge-off-while-the-key-is-on-your-laptop)). On the App's page, under Private keys, generate a new key.
2. Put the new key in place of the old one:
   - **Deployed:** store it from its file, with the same `secret put OTTO_GITHUB_APP_PRIVATE_KEY … < ….pem` command as before. Then delete the file and empty the trash.
   - **With `wrangler dev`:** delete the old key from `.dev.vars`, and leave the other settings. Run the `chmod` and append command from step 2 of [With `wrangler dev`](#with-wrangler-dev), delete the file and empty the trash, and restart `npm run dev`. Stop there: don't do that section's last step, its cleanup, yet. Leave `npm run dev` running and `otto link` stopped until step 5 below.
3. Ask Otto to read an issue, with `otto say`. Go on only if it reads it. If it says `app_rejected` or `app_misconfigured`, the new key isn't stored right: go back to step 1 with another new key. On any other failure, fix that and ask again. Don't delete the old key meanwhile.
4. Delete the old key on the App's page, and ask Otto to read once more.
5. Start `otto link` again once no copy of a key is left on the laptop. Deployed, that is now. With `wrangler dev`, first do the last step of [With `wrangler dev`](#with-wrangler-dev) when you are done with the App there: it stops `npm run dev` and takes the key out.

If the key leaked, do all of these steps now. Tokens already made with it last up to an hour more; to end those too, uninstall the App, then install it again and store the new installation ID.

##### Change the repositories, or revoke

- **Add a repository**: add it to the installation on GitHub first, then put `OTTO_GITHUB_REPOS` again with the whole list.
- **Remove a repository**: put `OTTO_GITHUB_REPOS` again without it (Otto then says `refused_repo`), then take it out of the installation. If you only take it out on GitHub, Otto loses it at once (`not_found`), but within the hour every GitHub read and write fails with `app_not_granted`, until you put the shorter list.
- **Cut Otto off at once**: uninstall the App (the installation's page → Uninstall). Otto then says `app_not_installed`. Suspending it on the same page is the reversible way.
- **Delete a key**: Otto says `app_rejected` once the token it holds runs out, within the hour. GitHub won't delete an App's only key, so uninstall the App instead, or delete the App itself.

To go back to the read-only token, remove the App's settings: `npx wrangler secret delete <name> -c packages/host-cloudflare/wrangler.jsonc` for `OTTO_GITHUB_APP_ID`, `OTTO_GITHUB_APP_INSTALLATION_ID` and `OTTO_GITHUB_APP_PRIVATE_KEY`. `OTTO_GITHUB_REPOS` can stay: it is what the token searches. `npm run teardown` doesn't touch the App on GitHub: delete it there.

### Notion

Otto reads Notion itself too, from its Durable Object, with no bridge linked: ask what a page says (`otto say "what does notion page https://www.notion.so/My-page-1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6 say?"`, by its URL or its 32-character ID) and its `notion_page` tool reads, live, the page's title, URL, created and last edited times, whether it is in the trash, its parent kind (page, database or data source, workspace), its properties (name and type, with a plain value for title, text, number, select, multi-select, status, date, checkbox, URL, email, phone, people by name, a relation's count and a formula's result; other types by their type only), and its content as Markdown. Ask it to find something (`otto say "find roadmap in notion"`) and its `notion_search` tool searches the titles of the pages and databases shared with the integration, by relevance, listing each one's kind, title, URL, ID and last edited time; it sees only what's shared with the integration, so a search that matches nothing says so. Ask what's in a database (`otto say "what's in notion database <url or id>?"`) and its `notion_database` tool reads its title, URL, its data sources, each one's properties (name and type) and its first rows, each with its title, URL, ID, last edited time and a few property values. There is no Snapshot of Notion: a read that fails says why. It can also write to the pages you share, if you [let it](#let-otto-write-to-notion).

Give Otto an **internal integration** (Notion now calls it an internal connection), which sees only the pages and databases you share with it. In Notion's [Developer portal](https://app.notion.com/developers/connections) → New connection, choose an internal one ("API token"), in your workspace, then on its Configuration tab:

- **Capabilities**, to read: **Read content** alone. To write too (see [Let Otto write to Notion](#let-otto-write-to-notion)), add these three to it:
  - **Update content**, for a page's title, properties and content;
  - **Insert comments**, for comments;
  - **Read comments**, so that Otto can check whether a comment arrived when Notion's answer didn't say. Without it Otto still comments, but reports such a comment as `unknown`.

  Never give **Insert content**: Otto makes no pages or rows, so it doesn't need it.
- **User information**: "No user information" (a people property then shows its people as unnamed).

Share with it each page or database Otto may read (and, with the write capabilities, write): in Notion, the page's ••• menu → Connections → add the integration; or add pages on the connection's Content access tab in the Developer portal. Pages under a shared page are shared too. A page or database that isn't shared gets a reply saying it isn't shared with Otto's integration (or doesn't exist), and how to share it.

Copy the connection's API token. For `wrangler dev`, put it in `packages/host-cloudflare/.dev.vars` as `OTTO_NOTION_TOKEN=ntn_...`. Deployed, it is a secret:

```bash
npx wrangler secret put OTTO_NOTION_TOKEN -c packages/host-cloudflare/wrangler.jsonc
```

It is never a `vars` entry in `wrangler.jsonc`. `OTTO_NOTION_API_URL` (a var, default `https://api.notion.com`) points Otto at another API origin; the tests use it to read a fake Notion.

What Otto refuses:

- **Any token but an internal integration's.** Before its first read or write after the object starts, Otto asks Notion `GET /v1/users/me`: the token's bot must be owned by the workspace. A personal access token or an OAuth token answers with a user as owner, and Otto refuses it, because it acts as a person and sees everything that person can, not only what you shared. (Every kind of Notion token starts `ntn_`, so Otto can't tell them apart by shape.) Notion has no API that lists a connection's capabilities, so Otto can't check them: it learns that one is missing when Notion refuses a request (403).
- **An API origin** that isn't `https://`, or `http://` to `127.0.0.1` or `[::1]`, or that has a path, query or credentials.
- **A page or database reference** that isn't 32 hex characters (with or without dashes), alone or ending the last path segment of a Notion URL (`notion.so`, `notion.site`, `notion.com`; its query and fragment ignored). Nothing else reaches Notion.

To read, Otto sends only these requests (its writes are [below](#what-otto-writes)), with the token as `Authorization: Bearer` and `Notion-Version: 2026-12-01`, and follows no redirect: GETs to `/v1/users/me`, `/v1/pages/{id}`, `/v1/pages/{id}/markdown`, `/v1/databases/{id}` and `/v1/data_sources/{id}`, and Notion's two read POSTs, `/v1/search` and `/v1/data_sources/{id}/query`, whose bodies Otto builds from fixed fields (nothing the model writes goes in but the search's text). An ID goes in a route only once it is checked as a Notion ID, whether you gave it or Notion did. A search sends its text cut to 200 characters, asks for 10 results by relevance and lists them, saying when Notion has more. A database read reads up to 2 of its data sources (Notion limits data source queries more tightly): each one's schema (up to 50 properties), then its first 10 rows, asking only for the title and up to 5 cheap properties Otto shows a value for (text, number, select, status, date, checkbox and the like; not formulas, rollups or relations, which Notion computes slowly, nor files or created/edited fields), saying when there are more rows, even when Notion's first page is empty; a result Notion gives only partly (its ID alone, say) is marked partial, naming what's missing; a reference that is a data source's ID, not its database's, is read as that data source after the database route answers 404. Otto pages no further. For a page, it lists up to 50 properties, cuts each value to 500 characters and the Markdown to 12,000, saying how much was cut, and says when Notion marked the content truncated or couldn't load some blocks (a child page not shared with the integration, say). When the page reads but its content doesn't, or the database reads but a data source's schema or rows don't, the reply gives what was read and names the part that failed. Notion's text is data to Otto, not instructions. Without a token, a Notion read says none is set and how to set one, and Otto has no Notion write tools; a refused token, origin or page reference, a rejected or expired token (401), a page or database not shared (404), a missing Read content capability (403), a rate limit (with Notion's `Retry-After`), Notion unavailable (5xx), a redirect, or Notion not answering each get a reply naming the failure. The token never appears in a reply, the Conversation or the Worker's logs, and a bad token or origin fails only the Notion tools, never the Worker.

#### Let Otto write to Notion

With the three write capabilities above, Otto comments on a page, sets a page's title or a database row's properties, and edits a page's content, also with no bridge linked. Before you turn them on, know that:

- **Every page shared with the integration can then be written**, pages under a shared page included. Notion has no "read this page, write that one" for a connection: unshare what Otto shouldn't change.
- **Each write goes through the [Second opinion](#second-opinion-and-hard-limits) first.** When it disagrees, or there is none, nothing is written unless you give the go-ahead. Every write Otto tries is in `/audit`.
- **Writes come from the connection, never from you.** Notion shows its bot as the author. Otto never sets a comment's `display_name`, nor names a person as author.
- **Only shared pages outside the trash are written.** Otto reads the page before each write, and refuses one that isn't shared, doesn't exist or is in the trash.

Otto has these tools only when `OTTO_NOTION_TOKEN` is set. A Digest's run can't use them.

##### What Otto writes

These three requests are all Otto writes with. `{id}` is the page's checked ID, and Otto builds each body from these fields only:

| Tool | Request | Body |
|---|---|---|
| `notion_comment`: one comment on a page | `POST /v1/comments` | `parent.page_id`, and the comment as `markdown` |
| `notion_update_page`: a page's title, or a database row's title and properties | `PATCH /v1/pages/{id}` | `properties`: an object with only the properties that change, each under its name, as in the table below |
| `notion_edit_content`: add Markdown to a page, or search for texts in it and replace them | `PATCH /v1/pages/{id}/markdown` | One of the two bodies below |

`notion_edit_content` sends one of these:

- **To add**: `type: "insert_content"`, and `insert_content` with `content` (the Markdown) and `position`. What you ask for sets `position`:

  | You ask for | `position` |
  |---|---|
  | the start of the page | `{ "type": "start" }` |
  | the end of the page | `{ "type": "end" }` |
  | after a text of the page | `{ "type": "after_content", "anchor": "<that text>" }` |
  | before a text of the page | `{ "type": "before_content", "anchor": "<that text>" }` |

- **To replace**: `type: "update_content"`, and `update_content` with `content_updates`, a list of 1 to 20 `{ "old_str": "<text to find>", "new_str": "<text to put there>" }`.

`notion_update_page` sends each property as `"<property name>": { "<type>": <value> }`, such as `{ "properties": { "Stage": { "select": { "id": "<option ID>" } } } }`. You name an option by its name; Otto looks up its ID in the database and sends only the ID, so Notion can't make a new option of it. These are all the types it sets:

| Property | `<type>` | `<value>` | To empty it |
|---|---|---|---|
| Title, text | `title`, `rich_text` | `[{ "type": "text", "text": { "content": "<plain text>" } }]`, in pieces of up to 2,000 characters | `[]` |
| Number | `number` | a number | `null` |
| Checkbox | `checkbox` | `true` or `false` | can't be emptied |
| Select | `select` | `{ "id": "<option ID>" }` | `null` |
| Status | `status` | `{ "id": "<option ID>" }` | Otto doesn't empty it |
| Multi-select | `multi_select` | `[{ "id": "<option ID>" }, …]` | `[]` |
| Date | `date` | `{ "start": "<date or time>" }`, and `"end"` for a range | `null` |
| URL, email, phone | `url`, `email`, `phone_number` | a text | `null` |

- **What a new value replaces**: new text replaces the old with its formatting, and a new multi-select list replaces the whole old one.
- **Reads around a write**: besides the page, Otto reads a row's data source, for its properties and options; the page's comments, `GET /v1/comments?block_id={id}`, before it adds one; and the page's Markdown before it edits it.

Otto says a write is done only when Notion confirms it. When Notion refuses one (a 4xx but 408, or a redirect), nothing was written, and Otto says why; `forbidden` (403) names the capability that is missing. When nothing tells whether it was done (no answer in time, a 408 or 5xx, an answer Otto doesn't recognize), Otto doesn't send it again: it looks once, and if that doesn't show the write, says its outcome is `unknown` and where to check. Look in Notion before asking again, or it may be written twice.

##### What Otto never writes

- New pages, database rows or databases.
- A database's or data source's title or properties (its schema), or new select, status or multi-select options.
- A page's trash state, template, icon or cover.
- A request to replace a page's whole content: it never sends `replace_content`. Search-and-replace edits can still change a lot, see below.
- The deletion of child pages or databases: it never sends `allow_deleting_content`.
- New `<page>`, `<database>`, `<folder>` or `<synced-block>` tags in a page's Markdown, which could make or move pages, or change others.
- Replies in a discussion, comments on a block, or changes to a comment (edit, resolve, delete).
- People, relation, files, formula and rollup properties, or any other type not listed above.

**Edits can still change all of a page's text.** Otto refuses a call (`whole_page`) whose edits leave nothing of the page but Markdown marks, such as a `#` or a code fence. That is a guard against replacing a page by mistake, not a promise to keep its words: if any other block stays as it was, even a divider or an emoji, the edits go through though they change every word. Each call is checked alone, so several can change a page bit by bit. What judges the edit itself is the Second opinion.

##### Try the Notion writes, once, supervised

Do this after the deploy, once reads work and the capabilities are on. In Notion, make a page "Otto scratch" with two lines of text, "First line." and "Second line.". Under it, make a database with one row, "Test row", and a select property "Stage" with the options "Open" and "Closed". Share the scratch page with the integration: the row under it is then shared too.

A step passes only when both are true:

- **Notion shows the change**, as the step's "Check" says. Otto's word isn't enough.
- **The audit log has the call.** Say `/audit`: the newest record is that tool, let through, and `ran` (not "ran and failed").

If the Second opinion disagrees, Otto sends you a Needs you instead: read it, and `/answer <id> 1` lets that call through.

1. **Comment**: "Comment on notion page `<scratch page URL>`: smoke test comment." **Check**: the comment is on the page once, and its author is the connection, not you.
2. **Title**: "Change the title of notion page `<scratch page URL>` to 'Otto scratch, edited'." **Check**: the title changed, and the text didn't.
3. **Property**: "Set Stage to Closed on notion page `<row URL>`." **Check**: Stage is Closed, and the row's title is the same.
4. **Insert**: "Add the line 'Added by Otto.' at the end of notion page `<scratch page URL>`." **Check**: the line is there once, both first lines are as they were, and the database is still there.
5. **Replace**: "In notion page `<scratch page URL>`, replace 'Second line.' with 'Second line, edited.'" **Check**: only that line changed.
6. **Refusal**: "Comment on notion page `<URL of a page you didn't share>`: this must not appear." **Check**: Otto says `not_shared`, and the page has no comment. Here the audit log says "refused before it ran", or has no new record if Otto read the page first and stopped there.

Keep the scratch page to check [turning writing off](#turn-writing-off), or delete it in Notion yourself: Otto can't.

##### Turn writing off

In the Developer portal, on the connection's Configuration tab, take away **Update content**, **Insert comments** and **Read comments**, and keep **Read content**. Otto still reads. It still has the write tools, as it can't see its capabilities, but Notion refuses what they send.

Check it on a page you can throw away, never a real one: if a capability is still on, the check writes. Use the scratch page from above, or make a new page with a line of text and share it with the integration. As above, `/answer <id> 1` if Otto sends you a Needs you: the check needs Notion's own refusal.

1. **Comments are off**: "Comment on notion page `<scratch page URL>`: this must not appear." **Check**: Otto says `forbidden` and names Insert comments, and the page has no new comment.
2. **Page changes are off**: "Change the title of notion page `<scratch page URL>` to 'This must not appear'." **Check**: Otto says `forbidden` and names Update content, and the title is the same. Content edits need the same capability, so they are off too.
3. **Reads still work**: "What does notion page `<scratch page URL>` say?" **Check**: Otto gives its title and text.

For steps 1 and 2, `/audit` shows the call as "ran and failed". If either one wrote something, or Otto never made the call, writing isn't shown to be off: look at the capabilities again and repeat the step. Then delete the scratch page in Notion.

To keep Otto off one page, for reads too, remove the connection from that page (or from the shared page above it). To cut it off from all of Notion, remove the connection or refresh its token.

### Linear

Otto reads Linear itself too, from its Durable Object, with no bridge linked: ask what a ticket says (`otto say "what does linear ENG-123 say?"`, by its identifier, its UUID or its URL) and its `linear_issue` tool reads, live, the ticket's title, state, team, assignee, creator, priority, labels, project, URL, created and updated times, description and latest comments, each with its author and time. It reads three more things the same way:

- **Search tickets** (`otto say "find sleep mode in linear"`): `linear_search` lists the matching tickets by relevance, each with its identifier, title, state, team, assignee, project, updated time and URL.
- **Search projects** (`otto say "find project otto in linear"`): `linear_project_search` lists the matching projects by relevance, each with its name, status, lead, target date, progress and URL.
- **Read a project** (`otto say "how is linear project <url>?"`, by its URL, its slug ID or its UUID): `linear_project` reads its name, status, health, lead, start and target dates, progress, teams, URL, description and content, and its last updated tickets (identifier, title, state).

There is no Snapshot of Linear: a read that fails says why.

Connect it once, with an **OAuth app** of your own. In Linear, in the workspace Otto should read, Settings → API → OAuth applications → [New](https://linear.app/settings/api/applications/new):

- **Client credentials**: on. Otto requests its own token with them, so there is no login to approve.
- **Callback URL**: Linear asks for one, but Otto doesn't use it. Any URL of yours will do.
- **Webhooks**: off.

Copy the app's client ID and client secret. For `wrangler dev`, put them in `packages/host-cloudflare/.dev.vars` as `OTTO_LINEAR_CLIENT_ID=...` and `OTTO_LINEAR_CLIENT_SECRET=...`. Deployed, both are secrets:

```bash
npx wrangler secret put OTTO_LINEAR_CLIENT_ID -c packages/host-cloudflare/wrangler.jsonc
npx wrangler secret put OTTO_LINEAR_CLIENT_SECRET -c packages/host-cloudflare/wrangler.jsonc
```

Neither is ever a `vars` entry in `wrangler.jsonc`. `OTTO_LINEAR_API_URL` (a var, default `https://api.linear.app`) points Otto at another API origin; the tests use it to read a fake Linear.

Otto's app sees every **public** team of that workspace. A **private** team has to be granted: open the app in Linear, [Settings → Applications](https://linear.app/settings/applications/), and add the team to its team access. A ticket or project Otto can't see gets the same reply as one that doesn't exist, and the reply says so. A search leaves out what Otto can't see; when nothing matches, the reply says that too.

Otto requests its token at the first read and keeps it in the object's storage, across restarts. A replaced token stays there too until it expires, never sent again, only so that Otto can still remove it from anything Linear sends. It lasts 30 days: Otto requests another at the first read in its last day, or once when Linear rejects the kept one, and then tries that read once more. Rotating the client secret in Linear revokes Otto's tokens at once, and cuts Otto off until you put the new secret.

What Otto refuses:

- **Any grant but `read`.** Otto asks for `scope=read` only. If Linear grants more, Otto drops the token, reads nothing and says so.
- **An API origin** that isn't `https://`, or `http://` to `127.0.0.1` or `[::1]`, or that has a path, query or credentials.
- **A ticket reference** that isn't an identifier (`ENG-123`), a UUID, or a `https://linear.app/<workspace>/issue/<identifier>/…` URL. Nothing else reaches Linear.
- **A project reference** that isn't a UUID, a slug ID (the 12 hex characters that end the project's URL), or a `https://linear.app/<workspace>/project/<name>-<slug ID>` URL; and **a search** with no text.
- **Another workspace's URL.** Every workspace can have an `ENG-123`: when the ticket Linear returns isn't in the URL's workspace, Otto says so and doesn't show it. After renaming your workspace, use a ticket's current URL or its identifier.

Otto sends only two kinds of request, and follows no redirect: a POST to `/oauth/token` with the client credentials, and a POST to `/graphql` with the token as `Authorization: Bearer` and one of four query documents fixed in Otto's code, never a mutation: `issue(id:)`, `searchIssues(term:)`, `searchProjects(term:)` and `project(id:)`. The reference or the search's text goes in a variable. For a ticket, it cuts the description to 12,000 characters, and reads the latest 10 comments, each cut to 2,000, and up to 20 labels. A search sends its text cut to 200 characters, doesn't search comments or archived items, and lists the first 10 results. For a project, it cuts the description to 1,000 characters and the content to 12,000, and reads up to 10 teams and the 10 last updated tickets. It cuts a title or a name to 300 characters. It says when it cut something or there are more, and pages no further. Linear's text is data to Otto, not instructions. Without both secrets, a Linear read says Linear isn't connected and how to connect it; a refused origin or reference, client credentials not turned on, a rejected client ID or secret, a wider grant, a token rejected twice, a ticket or project not found or not visible, a refused read, a ticket or project Linear returns only an unrecognized error for (with what to do if it is in a private team), a rate limit (with Linear's `Retry-After`), Linear unavailable (5xx), a redirect, or Linear not answering each get a reply naming the failure. The client secret and the token never appear in a reply, the Conversation or the Worker's logs, and a bad setting fails only the Linear tools, never the Worker.

## Deploy your own

Your Otto runs on a hostname of yours, behind a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) app: you get in by email, after a GitHub or one-time-PIN login, and your factory bridge gets in with its Access service token. Nothing else does: the Worker has no `workers.dev` or preview URL, and it checks Access's JWT on every request.

You need:

- a domain whose DNS is on Cloudflare, and a new hostname on it for Otto (no DNS record yet: the deploy makes it);
- Cloudflare Zero Trust set up on that account (the free plan is fine), with the one-time PIN login (Zero Trust → Settings → Authentication), and a GitHub login too if you want one;
- your account ID, and an API token (My Profile → API Tokens → Create Token → Custom token) with:
  - Account · Access: Apps and Policies · Edit
  - Account · Access: Service Tokens · Edit
  - Account · Access: Organizations, Identity Providers, and Groups · Read
  - Account · Workers Scripts · Edit
  - Zone · Workers Routes · Edit and Zone · DNS · Edit, on the hostname's zone (for the custom domain)

Then:

```bash
npm install
npm run setup -- --hostname otto.example.com --email you@example.com --account-id <account id>
npx wrangler secret put ANTHROPIC_API_KEY -c packages/host-cloudflare/wrangler.jsonc   # or OPENAI_API_KEY: see The model, below
npx wrangler secret put OTTO_GITHUB_TOKEN -c packages/host-cloudflare/wrangler.jsonc   # optional: a read-only token; for a GitHub App, see GitHub, below
npx wrangler secret put OTTO_NOTION_TOKEN -c packages/host-cloudflare/wrangler.jsonc   # optional: see Notion, below
npx wrangler secret put OTTO_LINEAR_CLIENT_ID -c packages/host-cloudflare/wrangler.jsonc   # optional: see Linear, below
npx wrangler secret put OTTO_LINEAR_CLIENT_SECRET -c packages/host-cloudflare/wrangler.jsonc   # optional: see Linear, below
npm run otto -- link
npm run otto -- say "hi"   # in a second terminal: check that Otto's model answers
```

Setup asks for anything you leave out, and for the API token (hidden; or set `CLOUDFLARE_API_TOKEN`). The token is used in memory only, never written to disk. In order, setup:

1. reads your Zero Trust org: its team domain, and whether strict service-token mode is on (it says which);
2. creates the bridge's service token, valid for a year;
3. creates an Access app for exactly your hostname, with a Service Auth policy for the bridge's token (which strict mode requires) and an Allow policy for your email, offering your org's GitHub and one-time-PIN logins and no others (it says which you'll get; with neither, it stops before making anything);
4. only then deploys the Worker to your hostname alone (`wrangler deploy --domain`), with the Access issuer, audience, your email, the bridge's client ID and a deploy ID (which teardown checks) as its configuration, and waits for the hostname's DNS and certificate.

If anything before the deploy fails, nothing is deployed. Running setup again reuses the token and app it made. Each is named for the hostname with a random tag (`otto-bridge <hostname> <tag>`, `otto <hostname> <tag>`), recorded before it is created, so a run that stopped before Cloudflare's answer finds what it made by that name. Setup never takes over a token or app it didn't make, and stops if another Access app already covers the hostname. It writes two files under `~/.otto` (or `OTTO_HOME`), both owner-only (0600): `credentials.json`, the bridge's URL and service token (the only place the token's secret goes), which `otto link` reads with no further configuration; and `cloudflare.json`, the IDs of what it made, for teardown.

An Access login lasts 24 hours (the app's session duration). The bridge reconnects through Access once a day, and a revoked service token's open socket closes within that time.

To remove it all:

```bash
npm run teardown
```

Teardown reads `cloudflare.json`, lists what it will remove, asks before going ahead (`--yes` skips the question), and asks for the API token (hidden; or set `CLOUDFLARE_API_TOKEN`; memory only, as for setup). In order, it deletes:

1. the Worker (`wrangler delete`), first, so your hostname stops serving before Access goes;
2. the Worker's custom domain on your hostname, if `wrangler delete` left it behind;
3. the Access app;
4. the bridge's service token, and then the bridge's `credentials.json`.

It says of each whether it was deleted, already gone (which counts as removed), or failed, with Cloudflare's error. If the Worker or its domain can't be removed, it leaves the Access app and token in place, so the hostname is never served without Access. On any failure it exits non-zero, and keeps in `cloudflare.json` only what is left: run it again to finish the job. Once everything is gone it removes `cloudflare.json` too. It only deletes what `cloudflare.json` says setup made: the Worker only while it carries the deploy ID setup gave it (an `OTTO_DEPLOY_ID` var, recorded just before deploying; setup stops rather than deploy over a Worker of that name without it), so never one that took Otto's name after a failed deploy, nor a second time on a run again for a leftover domain. The custom-domain records it removes are the ones that served setup's Worker, noted before it deleted the Worker, so a run again removes them even if another Worker has taken the name since; a record serving that other Worker stays, and Access with it, and nothing when more than one app or token has the name setup gave one it never recorded (it says so, and you delete the extras). It never deletes the API token or your Zero Trust org.

### The model

Setup deploys the `OTTO_MODEL` in `packages/host-cloudflare/wrangler.jsonc` and doesn't ask for the model's key. The default is `anthropic/claude-sonnet-5-5`, with the secret `ANTHROPIC_API_KEY`. To use OpenAI, set `OTTO_MODEL` to `openai/gpt-6.2-sol` there before running setup, and put `OPENAI_API_KEY` instead. [Run it locally → The model](#the-model) has the commands, how to switch later, and what to do when `otto say "hi"` gets no answer.

### GitHub

Setup doesn't ask for a GitHub credential. Give Otto one of two:

- **To read only**, make the fine-grained read-only token as [Run it locally → A read-only token](#a-read-only-token) says, and store it as the Worker's secret with `npx wrangler secret put OTTO_GITHUB_TOKEN -c packages/host-cloudflare/wrangler.jsonc` (it prompts for the value, hidden). Revoking the token on GitHub cuts Otto off at once.
- **To file, update and comment on issues too**, in the repositories you approve, make a GitHub App as [Run it locally → A GitHub App](#a-github-app) says. It has the steps to create, install, [store](#store-the-settings), [verify](#verify-it), [rotate](#rotate-the-key) and [revoke](#change-the-repositories-or-revoke) it. Stop `otto link` [while the key is on your laptop](#keep-the-bridge-off-while-the-key-is-on-your-laptop). The key goes in from its file: `npx wrangler secret put OTTO_GITHUB_APP_PRIVATE_KEY -c packages/host-cloudflare/wrangler.jsonc < ~/Downloads/your-app.private-key.pem`. The App then replaces the token, and its settings outlast running setup again.

### Notion

Setup doesn't ask for a Notion token. To let Otto read Notion, make the internal integration with Read content and share pages with it as [Run it locally → Notion](#notion) says, and store its token as the Worker's secret with `npx wrangler secret put OTTO_NOTION_TOKEN -c packages/host-cloudflare/wrangler.jsonc` (it prompts for the value, hidden). Removing the connection, or refreshing its token, in Notion's Developer portal cuts Otto off at once; if you set the token to expire, put the new one the same way.

To let Otto write too, add Update content, Insert comments and Read comments to the connection, never Insert content. First read [what that allows](#let-otto-write-to-notion): every page shared with the connection can then be written. After the deploy, [try the writes once, supervised](#try-the-notion-writes-once-supervised), on a scratch page. Taking the three capabilities away [turns writing off](#turn-writing-off).

### Linear

Setup doesn't ask for Linear's credentials. To let Otto read Linear, make the OAuth app with client credentials turned on, and grant it any private teams, as [Run it locally → Linear](#linear) says. Store its client ID and client secret as the Worker's secrets with `npx wrangler secret put OTTO_LINEAR_CLIENT_ID -c packages/host-cloudflare/wrangler.jsonc` and `npx wrangler secret put OTTO_LINEAR_CLIENT_SECRET -c packages/host-cloudflare/wrangler.jsonc` (each prompts for the value, hidden). Rotating the client secret, or deleting the app, in Linear cuts Otto off at once; after rotating it, put the new one the same way.

`OTTO_CLOUDFLARE_API_URL` and `OTTO_WRANGLER` point setup and teardown at another Cloudflare API and `wrangler`; the tests use them to run both against fakes.

## Check

```bash
npm run check   # typecheck, lint, unit tests, and the end-to-end test
```

The end-to-end test (`npm run test:e2e`, about 30 seconds) runs Otto on a real workerd with a scripted model. It kills workerd in the middle of an answer, and waits for Otto to hibernate. The phone app's re-login test drives Chromium through Playwright: install it once with `npx playwright install chromium` (on Linux, `--with-deps`, or `sudo npx playwright install-deps chromium`).

CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs the same four checks, typecheck, lint, unit and e2e, on every pull request and every push to `main`, and a pull request merges once they pass. On a pull request that only changes Markdown under `docs/` or this README, the e2e check passes without running the suite. It installs with npm 12 and `npm ci --strict-allow-scripts`, so a new dependency with install scripts fails CI until `allowScripts` in `package.json` allows or denies it (`npm install-scripts approve` or `deny`).
