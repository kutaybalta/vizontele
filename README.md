# Watch Party

Serverless, two-user, purely static P2P watch party library.

A headless library: the host streams a local video file with burned-in
subtitles and voice, and exchanges real-time text chat with a single guest over
WebRTC (PeerJS). Fully static deployment — no backend, no API keys, no secrets
in the source.

> **Status:** package setup only (implementation-plan steps 0.1 and 0.2). The
> `createWatchParty` factory is not implemented yet (Phase 1).

## Develop

```sh
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit
npm run build     # emit dist/ + declarations
```

## Documents

- `watch-party-spec.md` — technical specification
- `watch-party-api.md` — public API contract
- `watch-party-api.d.ts` — reference type contract (do not copy into `src/`)
- `watch-party-implementation-plan.md` — phased implementation plan

## License

MIT
