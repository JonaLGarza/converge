# Converge

**A local-first CRDT sync engine and a real-time collaborative canvas, built in the open, with a
correctness gate you can re-run yourself.**

> **Status: phase 1 (CRDT core) almost complete.** The core is implemented, and CI runs the
> convergence gate on every pull request: 10,000 generated multi-replica scenarios must converge, and
> the gate must catch 10 bugs injected into the core. **One phase-1 item is missing**: the z-order key
> helper `between()` and its `equalZKeys` coverage label. See the [roadmap](#status-and-roadmap) for
> exactly what exists today.

## Vision

Figma-style multiplayer where the network is optional. Every client holds the full document,
edits apply instantly and offline, and replicas converge whenever they talk to each other, through
a small relay server that never needs to understand the document.

- **`@converge/core`**: a dependency-free TypeScript CRDT. FugueMax sequences, last-writer-wins
  maps, atomic transactions, change events shaped for a renderer, and a canonical state encoding.
- **A collaborative canvas** on top of it: shapes, z-order, groups, presence, undo.
- **A Rust relay server** (phase 2) that appends opaque blocks to a durable log and serves catch-up.
- **A test harness that tries hard to break all of the above**, and a public gate that has to pass
  before each phase is called done.

## Why this is hard

CRDTs are easy to demo and hard to get right. The interesting failures only appear under
concurrency nobody typed on purpose. These are the properties the ADRs commit to; the
[roadmap](#status-and-roadmap) says which of them exist in code today.

- **Convergence under any delivery order.** Updates arrive out of causal order, duplicated, split
  at arbitrary boundaries, or after a partition heals. Every replica must still reach
  *byte-identical* state, not just the same visible JSON.
- **Interleaving.** Two people typing at the same spot must not produce `HWeolrllod`. Converge uses
  FugueMax (Weidner & Kleppmann, 2023), which is proven maximally non-interleaving, and the phase-1
  gate will test the precise run-contiguity statements that are actually achievable.
- **Intent, not just convergence.** A concurrent move and recolour of the same shape must both
  survive, and no shape may end up at a position nobody chose. Properties are grouped into LWW
  registers by user intent (`xy`, `size`, `parentZ`, ...).
- **Offline for a week.** Pure Lamport clocks make long-offline edits always lose. Converge
  lower-bounds Lamport by an injected wall clock, so who wins is sensible while convergence never
  depends on the clock.
- **Reproducibility.** A random-testing gate is only worth something if every failure replays
  bit-for-bit. All randomness and time in the core are injected, enforced by a CI check.
- **Is the gate meaningful?** Passing 10,000 random scenarios proves little if the generator is
  weak. The phase-1 gate will also track coverage labels and must *fail* against ~10 deliberately
  broken mutants of the core.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (each replica)"]
    web["apps/web<br/>Vite + React"]
    canvas["@converge/canvas<br/>scene mirror + renderer<br/><i>phase 3</i>"]
    core["@converge/core<br/>FugueMax lists, LWW maps,<br/>transactions, events, encodeState"]
    protocol["@converge/protocol<br/>wire codec + SPEC.md<br/><i>phase 2</i>"]
    web --> canvas
    canvas --> core
    canvas --> protocol
  end

  subgraph Server["Relay (phase 2)"]
    relay["apps/sync-server<br/>Rust: block log, seq cursor,<br/>fan-out, awareness"]
    pg[("Postgres 18")]
    relay --> pg
  end

  protocol <-->|"WebSocket converge.v1<br/>delta blocks + catch-up"| relay

  subgraph Test["Test harness (dev only)"]
    testkit["@converge/testkit<br/>scenario generator, network + relay model,<br/>naive FugueMax oracle, corpus"]
  end
  testkit -.->|drives N replicas| core
```

Key decisions, each recorded as an ADR:

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-crdt-algorithm.md) | FugueMax (tree form) for sequences; per-key LWW by `(lamport, clientId)`; implicit named roots; canonical state |
| [0002](docs/adr/0002-sync-protocol.md) | Delta blocks with strict contiguity; server seq cursor for catch-up; a relay that is not CRDT-aware |
| [0003](docs/adr/0003-server-and-persistence.md) | Rust server, actor + writer pipeline, Postgres 18 block log, compaction design |
| [0004](docs/adr/0004-repo-structure-and-tooling.md) | pnpm + Turborepo monorepo, `tsc -b`, Biome 2, Vitest + fast-check, CI layout and budget |
| [0005](docs/adr/0005-core-api.md) | `Doc` API: transactions, coalescing, events, injected `rng`/`now`/`clientId`, determinism rules |
| [0006](docs/adr/0006-testing-strategy.md) | Scenario JSON reproducers, network model, invariants, oracles, coverage labels, mutants, corpus |
| [0007](docs/adr/0007-core-phase-1-details.md) (proposed) | What the core settles for phase 1: nested map handles, superseded ops, state layout, buffering, events |
| [0008](docs/adr/0008-z-order-keys.md) (proposed) | Z-order keys: a render order that can split ties, and how `between()` picks a key |

ADRs 0001-0004 went through three independent reviews, and ADRs 0005-0006 were written to close
gaps those reviews found; the 80 findings and how each was resolved are in
[`docs/adr/reviews/resolution.md`](docs/adr/reviews/resolution.md).

## Status and roadmap

| Phase | Scope | Gate (must pass to close the phase) | Status |
|---|---|---|---|
| **0. Foundation** | Monorepo, toolchain, CI, core API surface as typed stubs, testkit skeleton, web stub | Install, lint, boundary + determinism checks, typecheck, build and tests green in CI | **Done** |
| **1. CRDT core** | FugueMax tree, LWW maps, transactions and events, `encodeState`, testkit runner, network + relay model, naive FugueMax oracle | **10,000** fixed-seed scenarios converge (byte-identical state); every coverage label >= 5%; the 1k gate fails for **every** mutant | **In progress**: gate green; `between()` and its label pending |
| **2. Sync** | Wire codec + SPEC.md + conformance vectors, Rust relay server, Postgres 18 | TS and Rust vector manifests match; N clients converge against the real server through disconnects and server kills; every acked batch survives a kill | Planned |
| **3. Canvas** | `@converge/canvas`, renderer, presence, groups, Playwright multi-context E2E | N browser contexts reach the same state hash; acyclic render tree; a 2 s drag of 50 shapes stays within its op budget | Planned |
| **4. Persistence and undo** | IndexedDB, Web Locks clientId reuse, local undo manager, compactor | To be fixed by an ADR before the phase starts | Planned |
| **5. Performance** | Run-length FugueMax form, benchmarks | Run-length form differentially equal to the phase-1 tree; published benchmarks against Yjs baselines | Planned |

What exists in code today:

- `@converge/core`: the full API of ADR 0005 and ADR 0007, and the z-order keys of ADR 0008. FugueMax lists in tree form, LWW maps with
  nested maps and references, atomic transactions with coalescing and rollback, buffering of
  out-of-order updates, `change` and `update` events, and a canonical binary state. Property tests cover
  convergence under reordering, duplicates and reloads, and compare list order with a naive FugueMax.
- `@converge/testkit`: a scenario generator; a runner with a lossy, reordering network, partitions,
  reloads and a model of the relay; and a reference model that decodes updates on its own and checks
  the result against a naive FugueMax and a brute-force LWW. Yjs is a second, partial oracle. Failures
  shrink to a JSON file that `pnpm testkit replay` runs again.
- `apps/web`: a Vite + React page with a placeholder canvas that creates a `Doc` outside React.
- CI: lint, boundary and determinism checks, typecheck, tests, build, corpus replay, the 10,000-scenario
  gate in 4 shards, the mutant check, and one aggregate required check.

## Getting started

Requirements: Node 26 (see `.nvmrc`; Node 22.12+ also works for local development) and pnpm 10.28.

```sh
pnpm install
pnpm lint        # Biome + package boundary check + core determinism check
pnpm typecheck   # tsc -b over all project references
pnpm test        # Vitest + fast-check
pnpm build       # libraries (tsc -b) and the web app (Vite)
pnpm dev         # web demo at http://localhost:5173

CONVERGE_SHARD=1/4 pnpm gate   # one shard of the convergence gate
pnpm test:corpus               # replay the regression corpus
```

## Repository layout

```
packages/core      @converge/core     CRDT and public API, zero runtime dependencies
packages/testkit   @converge/testkit  generator, models, oracles, regression corpus (dev only)
apps/web           Vite + React demo
docs/adr           architecture decision records and their reviews
scripts            boundary and determinism checks used by CI
```

## Contributing

Read [`AGENTS.md`](AGENTS.md): one owner per package, an ADR before any public contract change,
a failing test (or corpus scenario) before every bug fix, and determinism rules for the core.
Commits follow Conventional Commits.

## License

[MIT](LICENSE) © 2026 Jonathan Arturo López de la Garza
