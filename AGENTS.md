# Agent and contributor rules

This file is the contract for every AI coding agent and human contributor working on Converge.
`CLAUDE.md` imports it. The accepted architecture lives in [`docs/adr/`](docs/adr/); when this file
and an ADR disagree, the ADR wins and this file gets fixed.

## Commands

| Task | Command |
|---|---|
| Install | `pnpm install` (Node 26 per `.nvmrc`; Node >= 22.12 also works locally) |
| Lint (Biome + boundary + determinism checks) | `pnpm lint` |
| Auto-fix formatting and imports | `pnpm format` |
| Typecheck everything (`tsc -b` project references) | `pnpm typecheck` |
| Build libraries and the web app | `pnpm build` |
| Unit and property tests (Vitest + fast-check) | `pnpm test` |
| One package only | `pnpm --filter @converge/core test` |
| Regression corpus replay | `pnpm test:corpus` |
| Convergence gate (one shard) | `CONVERGE_SHARD=1/4 pnpm gate` |
| Mutant check (the gate must catch 11 injected bugs) | `pnpm gate:mutants` |
| Replay one scenario | `pnpm testkit replay <file.json>` |
| Soak test with random seeds | `pnpm testkit soak [count] [seed]` |
| Web demo | `pnpm dev` |

Before declaring any task done, run `pnpm lint && pnpm typecheck && pnpm test` and make them pass.
Never weaken a check, skip a test or loosen `tsconfig` to get green; fix the cause.

## Working rules

1. **One agent per package.** An agent session owns exactly one package or app (`packages/core`,
   `packages/testkit`, `apps/web`, ...). Changes that cross a package boundary are split into
   separate changes, or coordinated explicitly by whoever owns the integration.
2. **ADR before contract changes.** Anything that changes a public API (`src/index.ts` exports),
   the scenario format, an encoding, a boundary rule, or a toolchain version needs a new or amended
   ADR in `docs/adr/NNNN-title.md` *before* the code. Internal refactors do not.
3. **Bugs are reproduced with a failing test first.** Write the failing test (or the minimised
   scenario), commit it with the fix. Convergence failures go to
   `packages/testkit/corpus/<date>-<slug>.json` and are replayed on every PR (ADR 0006 §8).
4. **Do not implement ahead of the phase.** Phase 0 ships interfaces and stubs; unimplemented API
   throws `NotImplementedError` naming its ADR section. Do not stub a behaviour with a fake result.
5. **Conventional Commits** (`feat(core): ...`, `fix(testkit): ...`, `docs(adr): ...`, `ci: ...`).

## Package boundaries (ADR 0004 §2, enforced by `scripts/check-boundaries.mjs`)

- `@converge/core` imports nothing internal and has **zero runtime dependencies**.
- `@converge/testkit` may import `core`; everyone else uses it as a **devDependency only**.
- `@converge/protocol` (phase 2) imports nothing internal.
- `@converge/canvas` (phase 3) may import `core` and `protocol`.
- Apps import packages, never the reverse.
- Each package exports only `"."` -> `src/index.ts`. Workspace consumers resolve sources through the
  `@converge/source` export condition, so there is no watch-build.

## Determinism rules for `packages/core` (ADR 0005 §8)

Enforced by `scripts/check-determinism.mjs` and a Biome `noRestrictedGlobals` override:

- No `Math.random`, `Date.now`, `new Date`, `performance`, `crypto`, timers, `WeakRef` or
  `FinalizationRegistry` anywhere in `packages/core/src` **except `src/defaults.ts`**.
- Randomness and time are injected: `new Doc({ clientId?, rng?, now? })`. The testkit always
  injects all three, derived from the scenario.
- Never iterate a `Map`/`Set` to produce encoded output or an ordering decision without sorting.
- No floating-point arithmetic in ordering decisions. Fractional keys are strings.
- Map keys are ordered by UTF-8 byte order (`compareUtf8`), not JS string `<`.

## TypeScript

`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`,
`erasableSyntaxOnly` (no enums, no parameter properties), ESM only, ES2022.
`isolatedDeclarations` in `core`: every export needs an explicit type. Relative imports use the
`.ts` extension; `tsc` rewrites them to `.js`.

## Testing (ADR 0006)

- Property tests use fast-check; a scenario JSON file, not a seed, is the reproducer.
- The scenario format is versioned (`v: 1`). A generator change bumps `GENERATOR_VERSION` and
  re-baselines `packages/testkit/gate/seeds.json`.
- Keep unit tests fast; the 10k-scenario gate runs in CI as 4 shards with a < 3 min target.
