# Otto

An owner's always-on co-pilot for their [factory](https://github.com/geut/factory-skills). Otto watches the factory, unblocks tickets, talks with you at the desk or on the phone, and proposes ways to run the factory better. Each owner self-hosts their own Otto on Cloudflare.

Start with:

- [GLOSSARY.md](./GLOSSARY.md): the language
- [docs/adr](./docs/adr): the decisions

## Layout

```
packages/core/             # Otto: pi-durable extensions and the bridge protocol, host-agnostic
packages/factory-bridge/   # runs next to a factory: `otto link`, `otto say`
packages/host-cloudflare/  # the Durable Object host
apps/mobile/               # the phone client (planned)
```

The core never imports a host.

## Run it locally

You need Node 24 or later.

```bash
npm install
cp packages/host-cloudflare/.dev.vars.example packages/host-cloudflare/.dev.vars   # then put your Anthropic key in it
npm run dev                  # Otto in a Durable Object, on `wrangler dev` (:8787)
npm run otto -- link         # in a second terminal: the factory bridge dials out to Otto
npm run otto -- say "hi"     # in a third: say a line to Otto and print its answer
```

`otto link` keeps the link up and reconnects after any drop. A line said while Otto can't be reached waits in the bridge's journal (`~/.otto`, or `OTTO_HOME`) and is sent once the link is back. Point the bridge somewhere else with `OTTO_URL`.

Otto talks with `anthropic/claude-sonnet-5-5` unless `OTTO_MODEL` in `packages/host-cloudflare/wrangler.jsonc` says otherwise. Deployed, its key is a secret: `npx wrangler secret put ANTHROPIC_API_KEY`.

## Check

```bash
npm run check   # typecheck, lint, unit tests, and the end-to-end test
```

The end-to-end test (`npm run test:e2e`, about 30 seconds) runs Otto on a real workerd with a scripted model. It kills workerd in the middle of an answer, and waits for Otto to hibernate.

CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs the same four checks, typecheck, lint, unit and e2e, on every pull request and every push to `main`, and a pull request merges once they pass. It installs with npm 12 and `npm ci --strict-allow-scripts`, so a new dependency with install scripts fails CI until `allowScripts` in `package.json` allows or denies it (`npm install-scripts approve` or `deny`).
