# CLAUDE.md

Converge is a local-first CRDT sync engine plus a collaborative canvas. The rules for every agent
are in `AGENTS.md` (imported below) and the architecture is in `docs/adr/` (ADR 0001-0006).

The short version:

- One agent per package. Stay inside the package you were assigned.
- ADR before any public contract change.
- Bugs: failing test (or corpus scenario) first, then the fix, committed together.
- `packages/core` is deterministic: no `Math.random`, `Date.now`, `crypto`, `performance`, timers
  outside `src/defaults.ts`. Inject `rng`, `now` and `clientId`.
- Done means `pnpm lint && pnpm typecheck && pnpm test` pass.

@AGENTS.md
