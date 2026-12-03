# Spike: a WebSocket through Cloudflare Access

> **PROTOTYPE, throwaway.** This spike answers one question and is never built on. It runs against your Cloudflare account, and `npm run cleanup` removes everything it created.

**Question.** Can both of Otto's clients open a WebSocket to a Durable Object behind a Cloudflare Access self-hosted app, and stay connected?
- the factory bridge, a Node process using a **service token**;
- the owner, in a browser after an **Access login**.

And then:
- Can the Worker verify who is connecting (Access JWT, checked with `jose`)?
- What happens when a socket stays open past the Access session?
- Does the object hibernate while the socket is open?

## Run

```bash
npm install
npm run wizard    # about 10 minutes, plus an optional 25-minute hold at the end
```

Then paste `results.log` back into the chat, or commit it to this branch. `npm run cleanup` removes the Worker, the Access app and the service token.

**The wizard's stages.** Check them before you run it.

| # | Stage | What you do | What it writes |
|---|---|---|---|
| 1 | What you need | Confirm you have a domain on Cloudflare, Zero Trust, and Node 22+ | — |
| 2 | Hostname and owner | Type a new subdomain (no DNS record yet) and your email | `.env`: `OTTO_SPIKE_HOST`, `OTTO_SPIKE_OWNER_EMAIL` |
| 3 | Wrangler login | `wrangler login` if needed, then copy the Account ID | `.env`: `CF_ACCOUNT_ID` |
| 4 | API token | Create a custom token with **Account · Zero Trust · Edit** and paste it | Nothing: the token stays in memory. It reads your team domain and whether strict service-token mode is on |
| 5 | Service token | Confirm | Creates `otto-spike-bridge`. `.env`: its ID, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` |
| 6 | Access app | Confirm | Creates `otto-spike` for the hostname, **before** any deploy. It has a 15-minute session and two policies: Service Auth for the token, Allow for your email. `.env`: `ACCESS_APP_ID`, `ACCESS_AUD` |
| 7 | Deploy | Confirm | `wrangler deploy --domain <host>` with the AUD and team domain as vars. There's no `workers.dev` or preview URL, since either would skip Access |
| 8 | The bridge's view | Read the probe | `results.log` |
| 9 | Browser and hold | Log in with the PIN, click Connect, type one line about what you saw. Optionally run the 25-minute hold | `results.log` |

Files:
- `src/worker.ts` is the Worker and the `Probe` Durable Object. `/` is a test page for the browser; `/whoami` and `/ws` verify the Access JWT.
- `client.mjs` is the bridge's side.
- `wizard.sh` does the setup and `cleanup.sh` the teardown.

## What the probe checks (`npm run probe`)

1. `GET /whoami` without credentials: refused. Either a redirect to the login page, or 401/403 under strict service-token mode.
2. `GET /whoami` with the service token: 200, and the Worker sees `kind: "service token"`.
3. WebSocket upgrade without credentials: refused, as in 1.
4. Upgrade with a wrong secret: refused.
5. Upgrade with the service token: **101**.
6. A WebSocket session: `whoami` returns the verified identity and the object's instance.

`npm run hold` (25 min) keeps the socket open past the 15-minute session:
- It pings every 30 s; the runtime answers without waking the object.
- It sends `whoami` every 2 min and reports any close.
- A new object instance on an unchanged socket means the object hibernated and woke.

## Verdict: **pending your run**

The deployed half needs your account. Here is what's already known, and what only your run can show.

**Already known (local `wrangler dev`, no Access):**
- **Node's built-in WebSocket (undici, Node 24) sends custom headers.** `new WebSocket(url, { headers })` delivered `CF-Access-Client-Id` to the Worker: `sawServiceTokenHeaders: true` on the socket. The bridge needs no extra WebSocket library to present its service token. Browsers can't do this, which is why the owner's side relies on the Access cookie instead.
- **The object hibernates with the socket open.** It ran the 1-minute hold locally with pings every 30 s, and saw no close. The object instance changed from `dbf89719` to `fab6a241` while the socket stayed open. The runtime answers pings, so they don't wake the object.

**Only your run can show:**
- whether Access passes the upgrade (**101**) for a service token on a hostname app. ADR-0001 rests on this. Earlier research found the Worker-level Access toggle rejects WebSockets, which is why this spike uses a hostname app;
- what a refused upgrade looks like under your org's strict mode (the wizard logs the setting);
- whether an open socket outlives the 15-minute Access session, or gets cut when the session ends;
- whether the deployed object hibernates the same way.
