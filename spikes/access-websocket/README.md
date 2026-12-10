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
| 4 | API token | Create a custom token with **Account · Zero Trust · Edit** and paste the token itself, not the curl test command. The wizard checks it with Cloudflare and asks again if it's refused | Nothing: the token stays in memory. It reads your team domain and whether strict service-token mode is on |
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

1. `GET /whoami` without credentials: a redirect (302) to the login page, even under strict service-token mode.
2. `GET /whoami` with the service token: 200, and the Worker sees `kind: "service token"`.
3. WebSocket upgrade without credentials: refused, as in 1.
4. Upgrade with a wrong secret: 401 under strict service-token mode, a redirect without it.
5. Upgrade with the service token: **101**.
6. A WebSocket session: `whoami` returns the verified identity and the object's instance.

`npm run hold` (25 min) keeps the socket open past the 15-minute session:
- It pings every 30 s; the runtime answers without waking the object.
- It sends `whoami` every 2 min and reports any close.
- A new object instance on an unchanged socket means the object hibernated and woke.

## Verdict: **works**

Run by the owner on 2026-12-09 against a real Access app, with strict service-token mode on.

| Probe | Result |
|---|---|
| 1. `GET /whoami`, no credentials | 302 to the Access login page |
| 2. `GET /whoami`, service token | 200, `kind: "service token"`, `type: "app"` |
| 3. Upgrade, no credentials | 302 to the login page |
| 4. Upgrade, wrong secret | 401 |
| 5. Upgrade, service token | **101** |
| 6. `whoami` over the socket | the service token's identity, verified by the Worker |
| Browser, after the PIN login | the socket opened; `whoami` returned `kind: "person"` with the owner's email |
| 25-minute hold | 0 closes; 14 object instances |

What it settled:
- **Access passes a WebSocket upgrade for a service token on a hostname app.** The bridge's link in ADR-0001 works as designed. The Worker verifies the Access JWT on the upgrade and sees the token's client ID as its `common_name`.
- **Strict mode only changes failed service tokens.** A request with no credentials still gets a 302 to the login page. One that presents a wrong token gets 401. So the bridge can tell a bad token (401) from a missing one (302).
- **Access checks a socket only when it opens.** One socket stayed open for 25 minutes with no close, although its Access token expired after 15 (898 s left at connect). Neither an ended session nor a revoked service token cuts an open socket. To cut off a bridge or a phone, the object must close their sockets itself.
- **The deployed object hibernates with the socket open.** Every `whoami`, 2 minutes apart, met a new object instance, and the socket never closed. The pings every 30 s were answered by the runtime without waking the object. It matches the local run: there the instance changed from `dbf89719` to `fab6a241` within a minute.
- **Node's built-in WebSocket (undici, Node 24) sends custom headers.** `new WebSocket(url, { headers })` carries `CF-Access-Client-Id` and `CF-Access-Client-Secret`, so the bridge needs no WebSocket library. Browsers can't set headers, which is why the owner's side relies on the Access cookie.
