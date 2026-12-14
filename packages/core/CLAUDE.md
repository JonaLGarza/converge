# packages/core

`@converge/core`: the CRDT (ADR 0001) and its public API (ADR 0005). Zero runtime dependencies.

- Public surface = `src/index.ts`. Changing it needs an ADR first.
- Determinism: only `src/defaults.ts` may touch `crypto` or `Date.now`. Everything else uses the
  injected `rng` / `now`. `pnpm check:determinism` and Biome enforce it.
- `isolatedDeclarations` is on: annotate every exported function, constant and class member.
- Never derive encoded output or ordering from `Map`/`Set` iteration order without sorting. No
  floats in ordering decisions.
- Unimplemented API throws `NotImplementedError("Doc.x", "ADR 0005 §n")`. Phase 1 implements
  FugueMax (tree form), LWW maps, transactions, events and `encodeState`, in that order, each
  with property tests in `test/` and scenarios through `@converge/testkit`.
- Tests: `pnpm --filter @converge/core test` (Vitest + fast-check, in `test/`).
