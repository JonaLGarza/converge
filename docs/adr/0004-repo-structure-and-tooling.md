# ADR 0004: Repository structure, tooling and CI

- Status: Accepted (2026-12-14)
- Review history: Proposed 2026-12-14; revised after three reviews (`reviews/resolution.md`).
  Scope cut applied: phase-0 CI is TypeScript only. Rust and the wire codec arrive in phase 2.
- Phase: 0 (foundation). The phase-2 additions are marked as such.

## Context

One public monorepo holds TypeScript packages, a React demo and, from phase 2, a Rust server. It
will be developed for months with an AI coding assistant, so boundaries must be explicit, with small
packages, clear public APIs, and fast, deterministic tests. Phase 0 should take days.

## Options considered

| Concern | Options | Outcome |
|---|---|---|
| Workspace | **pnpm + Turborepo**; Nx (heavier); plain `pnpm -r` (no caching) | Turbo: about 20 lines of config, caches the convergence gate |
| TS build | **`tsc -b`**; tsup; unbuild | Libraries are ESM-only and need no bundling |
| App | **Vite SPA**; Next.js | Client-only canvas; SSR adds nothing and complicates workers/WebGPU |
| Tests | **Vitest + fast-check**; Jest | ESM-native; shrinking and model-based testing |
| Lint/format | **Biome 2**; ESLint + Prettier | One fast tool; strict tsconfig covers most typed rules |
| Rust location | **Root Cargo workspace (phase 2)**; separate repo | Shared vectors, atomic PRs |

## Decision

1. **Layout** (items marked P2 are created in phase 2, not before):
   ```
   converge/
     package.json  pnpm-workspace.yaml  turbo.json  biome.json  tsconfig.base.json  .nvmrc
     AGENTS.md  CLAUDE.md -> short pointer to AGENTS.md
     docs/adr/   docs/protocol.md (a link to packages/protocol/SPEC.md; no symlinks)
     packages/
       core/      @converge/core     CRDT + API (ADR 0001, 0005); zero runtime deps
       testkit/   @converge/testkit  generator, network model, relay model, oracles, corpus (ADR 0006)
       protocol/  @converge/protocol P2: wire codec, SPEC.md, vectors/
       canvas/    @converge/canvas   P3: scene mirror, renderer, React bindings
     apps/web/    Vite + React demo (P3; a stub in phase 0)
     Cargo.toml  rust-toolchain.toml  crates/converge-protocol/  apps/sync-server/   P2
     apps/compactor/                                                               P4
   ```
2. **Boundary rules** (enforced in CI by a small script that reads `package.json` dependencies):
   - `core` imports nothing internal.
   - `testkit` may import `core` and is a dev dependency only.
   - `protocol` imports nothing internal.
   - `canvas` may import `core` and `protocol`.
   - Apps import packages, never the reverse.
   - Each package exports only `src/index.ts`.
3. **TypeScript settings:**
   - `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
   - `isolatedDeclarations` in `core`.
   - ESM only. Target ES2022.
   - Vite and Vitest resolve package sources through `exports` conditions, so there is no watch-build.
4. **Determinism check:** a CI grep fails if `Math.random`, `Date.now`, `performance`, `crypto` or
   `new Date` appear in `packages/core/src` outside `defaults.ts` (ADR 0005).
5. **Versions.** The only facts stated here are the ones verified by the coordinator. Everything
   else is pinned at implementation time.
   - **Node 26** (Active LTS) in `.nvmrc` and `engines`.
   - **pnpm 10** major, pinned via `packageManager` to the exact 10.x installed locally (10.28.x).
     Installed in CI with `pnpm/action-setup`, without Corepack.
   - **TypeScript 6.x**, pinned exactly. TS 7 is not adopted, because tooling needs the programmatic API.
   - **Biome 2.x** and **Vitest + fast-check**, with exact versions pinned at scaffold time.
     Enable a type-aware floating-promise rule if the pinned Biome version provides one.
   - Phase 2: a Rust stable version pinned in `rust-toolchain.toml` (it must meet sqlx's MSRV),
     edition 2024, and **Postgres 18**.
6. **CI (GitHub Actions)**, with a PR wall-clock budget of **≤ 8 minutes**:
   - Phase 0-1 (TS only):
     - `ts` job: frozen install → `biome ci` → boundary and determinism checks → `turbo typecheck test build`
       → `pnpm test:corpus`.
     - `convergence` job: the fixed-seed 10k gate as a 4-shard matrix, target < 3 min (ADR 0006).
       Turbo cache keys include the testkit sources and the seed list.
     - `mutants` job (from the end of phase 1): a 1k-scenario gate against each deliberate mutant.
       Every mutant must fail.
     - One aggregator job is the single required check.
     - The 1M-scenario run is a **manual script** (`pnpm testkit soak --seeds …`) during phase 1.
   - Phase 2 additions:
     - `rust`: `fmt --check`, `clippy -D warnings`, `cargo test`, and `cargo sqlx prepare --check`
       against a Postgres 18 service. Uses `Swatinem/rust-cache`, saving only on `main`.
     - Vector tests run inside `ts` and `rust`, and a final job diffs the two manifests.
     - `e2e`: Node, the server binary and Postgres in one job, running `pnpm test:e2e`.
     - `dorny/paths-filter` skips the `rust` and `e2e` jobs on docs-only PRs.
     - A nightly cron job:
       - a sharded soak run
       - `cargo +nightly fuzz`, with `fuzz/` excluded from the workspace
       - differential codec fuzzing
       - `cargo deny` and `pnpm audit`
       - on failure, it opens or updates a GitHub issue that includes the replay command, because a
         red nightly nobody sees is useless.
   - Phase 3: Vitest browser mode (Playwright provider) for `canvas`, and Playwright multi-context
     E2E. Phase 5: COOP/COEP headers if `SharedArrayBuffer` is used.
7. **Process.**
   - ADRs in `docs/adr/NNNN-title.md`. Conventional Commits.
   - `AGENTS.md` states the boundary rules, test commands, determinism rules, and "a minimised failing
     scenario is committed to the corpus with its fix", so AI assistants follow the same contract.

## Consequences

- Positive: phase 0 is small: one toolchain, two packages that matter, and a CI under budget.
- Positive: zero-dependency `core` plus the determinism check keeps every run reproducible.
- Negative: CI is fully redesigned in phase 2 when Rust arrives. This is accepted to protect the
  phase-1 budget.
- Negative: Biome may miss some typed lint rules. Revisit if bugs slip through.

## Open questions

- When to publish `@converge/core` 0.x to npm (with Changesets). Leaning: after the phase-1 gate. A
  CI Node matrix covering older LTS lines comes with publishing.
- License: MIT vs dual MIT/Apache-2.0.
