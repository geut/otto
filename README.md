# Otto

An owner's always-on co-pilot for their [factory](https://github.com/geut/factory-skills). Otto watches the factory, unblocks tickets, talks with you at the desk or on the phone, and proposes ways to run the factory better. Each owner self-hosts their own Otto on Cloudflare.

Nothing is built yet. Start with:

- [GLOSSARY.md](./GLOSSARY.md): the language
- [docs/adr](./docs/adr): the decisions

## Layout (planned)

```
packages/core/             # Otto: pi-durable extensions, host-agnostic
packages/factory-bridge/   # runs next to a factory: its tools, its API and events
packages/host-cloudflare/  # the Durable Object host
apps/mobile/               # the phone client
```
