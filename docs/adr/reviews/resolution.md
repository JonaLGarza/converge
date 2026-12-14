# Review resolution: ADRs 0001-0004 (2026-12-14)

- Reviews: `devils-advocate.md` (DA), `backend-devops.md` (BD), `frontend-qa.md` (FQ).
- Owner/CEO decisions applied:
  1. **Scope cut** (DA S1):
     - Phase 1 is the TS core only: tree-form FugueMax, the transact/observer API, canonical state
       encoding, and the property and fuzz gate.
     - The wire codec, SPEC.md vectors and the Rust crate move to phase 2.
     - Phase-0 CI is TypeScript only.
  2. **Versions:** Node 26, pnpm 10 (local 10.28), TypeScript 6.x, Biome 2, Vitest + fast-check,
     and Postgres 18 for phase 2. Everything else is pinned at implementation time.
  3. **Sequence:** FugueMax, with a naive-FugueMax oracle and the reviews' testable non-interleaving
     statements. The Yjs claim is softened.
- Resolution values:
  - **Accepted**: the ADR changed. Some accepted changes are implemented in a later phase, but the
    decision is made now.
  - **Deferred**: the decision is postponed to the phase named.
  - **Rejected**: not adopted, with the reason given.
  - Two findings were split into a/b parts because they contained independent proposals.
- No BLOCKER is unresolved.

| id | reviewer | severity | resolution | where changed |
|---|---|---|---|---|
| DA-B1 | DA | BLOCKER | Accepted. FugueMax kept (owner decision), so DA's "plain Fugue" alternative is not taken. The oracle is a naive **FugueMax** validated against the paper's examples. "Non-interleaving" is replaced by forward/backward run contiguity + paper examples. The unsourced Yjs-bug claim is removed. | 0001 §1, options table; 0006 §4.11, §5, §7 (Fugue-order mutant) |
| DA-B2 | DA | BLOCKER | Accepted. Canonical state defined. Single float64 type, NaN/±Inf rejected, -0→+0, UTF-8 key order. Phase 1 has no runs, so no split normalisation is needed. Batching-equivalence and re-encode invariants added. | 0001 §7-8; 0006 §4.2, §4.6 |
| DA-B3 | DA | BLOCKER | Accepted. Implicit named roots. New containers only under their own ID as key. | 0001 §5; 0005 §2 |
| DA-B4 | DA | BLOCKER | Accepted (DA's alternative). Strict contiguity, `NON_CONTIGUOUS` rejection, client re-encodes via aligned `encodeUpdateFrom(sv)`, no byte-identical resend. Binding for phase 1 via the relay model. | 0002 §2, §4, §6; 0006 §2 |
| DA-S1 | DA | MAJOR | Accepted (CEO decision). Tree form, no RLE; codec, vectors and Rust in phase 2; TS-only CI; manual soak script. | 0001 §1; 0002 status; 0004 §1, §6 |
| DA-M1 | DA | MAJOR | Accepted. Transaction coalescing before IDs. Drag preview via awareness, commit on pointerup. | 0005 §3, §9 |
| DA-M2 | DA | MAJOR | Accepted. Lamport ≤ server now + 10 min. clientId bound to JWT `sub`. | 0002 §7 |
| DA-M3 | DA | MAJOR | Accepted. Actor + writer pipeline with `pending_sv`/`durable_sv`. In-flight duplicate test. | 0003 §2-3, tests |
| DA-M4 | DA | MAJOR | Accepted. Seq cursor + SV only for `ownClientIds`. Web Locks clientId reuse in phase 4. | 0002 §9; 0001 §4 |
| DA-M5 | DA | MAJOR | Accepted. Jittered suffix from injected RNG; `between()` takes neighbour shapes and never throws. | 0001 §10; 0006 §4.13 |
| DA-M6 | DA | MAJOR | Accepted. Dependencies are SV coverage, dead containers still receive ops, buffer is capped. | 0001 §5-6; 0006 §4.4 |
| DA-M7 | DA | MAJOR | Accepted (option 1). `lamport = max(maxSeen+1, now())` with injected clock. Server bound from M2. | 0001 §2; 0005 §1 |
| DA-M8 | DA | MAJOR | Accepted. Node 26 Active LTS. | 0004 §5 |
| DA-m1 | DA | MINOR | Accepted. TypeScript 6.x pinned; TS 7 not adopted (no programmatic API). | 0004 §5 |
| DA-m2 | DA | MINOR | Accepted (hedged). Enable a type-aware floating-promise rule if the pinned Biome 2.x provides one. | 0004 §5 |
| DA-m3 | DA | MINOR | Accepted. Postgres 18. | 0003 §4; 0004 §5 |
| DA-m4a | DA | MINOR | Accepted. `Store` trait with in-memory implementation; tests work against plain `DATABASE_URL`. | 0003 options, §12 |
| DA-m4b | DA | MINOR | Rejected: SQLite for the demo. Postgres kept (BD concurs): a production-shaped story, unique constraints, advisory locks for the compactor. The Store trait keeps the switch cheap. | 0003 options |
| DA-m5 | DA | MINOR | Accepted. `cargo +nightly fuzz` in the nightly job (phase 2). | 0004 §6 |
| DA-m6 | DA | MINOR | Accepted. Arithmetic varints in JS; 2^53 bound in both languages; boundary vectors. | 0002 §10-11 |
| DA-m7 | DA | MINOR | Accepted. WS subprotocol `converge.v1`; magic bytes only on persisted artifacts. | 0002 §8 |
| DA-m8 | DA | MINOR | Accepted. Awareness = length-prefixed UTF-8 JSON ≤ 4 KiB; `null` = leave. | 0002 §9 |
| DA-m9 | DA | MINOR | Accepted. `Hello` deadline and per-IP connection cap. | 0003 §6 |
| DA-m10 | DA | MINOR | Accepted. Cache the SV and block index only; payloads loaded by seq range; LRU with a byte budget. | 0003 §5 |
| DA-m11a | DA | MINOR | Accepted. No symlink; `docs/protocol.md` links to SPEC.md. | 0004 §1 |
| DA-m11b | DA | MINOR | Rejected: making Turborepo optional. About 20 lines of config, and it caches the deterministic convergence gate and typecheck; the owner's plan includes it. | 0004 options |
| BD-B1 | BD | BLOCKER | Accepted. Every mutation, deletes included, consumes counters; no delete set. The relay model in testkit enforces this in the phase-1 gate. | 0001 §3; 0002 §1, §4; 0006 §2, §7 (mutant) |
| BD-B2 | BD | BLOCKER | Accepted. `pending_sv` vs `durable_sv`. A pure-duplicate batch is acked only after the original commit. Catch-up is durable-only. | 0003 §2-3 |
| BD-B3 | BD | BLOCKER | Accepted. Writer task, `Committed{upto_seq}`, broadcasts and acks in seq order, a failed commit poisons the actor. | 0003 §3 |
| BD-M1 | BD | MAJOR | Accepted. Normative drop/accept/reject table. | 0002 §6 |
| BD-M2 | BD | MAJOR | Accepted. `snapshot?` in `SyncPart`. Compaction keeps tombstones; real GC needs a future ADR. | 0002 §9; 0001 §12; 0003 §10 |
| BD-M3 | BD | MAJOR | Accepted. Compactor design recorded (advisory lock, verify-before-insert, never deletes blocks); built in phase 4. | 0003 §10; 0004 §1 |
| BD-M4 | BD | MAJOR | Accepted. Chunked `SyncPart` ≤ 256 KiB + `SyncDone`; uploads ≤ 1 MiB, split by the client; axum size limits. | 0002 §9; 0003 §6 |
| BD-M5 | BD | MAJOR | Accepted. Lossy awareness slot, bounded inbox, token buckets, clientId binding for awareness. | 0003 §6; 0002 §7 |
| BD-M6 | BD | MAJOR | Accepted. Unique constraint, checks, cascades, `payload_format_version`, no `last_seq`, roomId check. `Ack.seq` now drives the client cursor. | 0003 §4; 0002 §9 |
| BD-M7 | BD | MAJOR | Accepted (merged with DA-m10). | 0003 §5 |
| BD-M8 | BD | MAJOR | Accepted. The server issues tokens (`/api/rooms`, `/token`); Origin check. | 0003 §7 |
| BD-M9 | BD | MAJOR | Accepted. `GET /v1/rooms/{roomId}/ws`. | 0002 §8 |
| BD-M10 | BD | MAJOR | Accepted. JSON conventions, invalid vectors, minimal-varint rejection, manifest diff. | 0002 §10-11 |
| BD-M11 | BD | MAJOR | Accepted. `e2e` job added in phase 2; vectors folded into the `ts`/`rust` jobs + a manifest diff job. | 0004 §6 |
| BD-M12a | BD | MAJOR | Accepted. Node 26. | 0004 §5 |
| BD-M12b | BD | MAJOR | Deferred until `@converge/core` is published to npm: a Node matrix for library consumers. | 0004 open questions |
| BD-m1 | BD | MINOR | Accepted. Committed `.sqlx/`, `prepare --check` in CI, `sqlx::migrate!`. Versions pinned at implementation time (not stated as fact). | 0003 §1, §4; 0004 §6 |
| BD-m2 | BD | MINOR | Accepted. Nightly fuzz with `fuzz/` excluded from the workspace. | 0004 §6 |
| BD-m3 | BD | MINOR | Accepted. Nightly opens/updates an issue on failure; sharded soak (phase 2; manual in phase 1). | 0004 §6 |
| BD-m4 | BD | MINOR | Accepted. PR budget ≤ 8 min, aggregator check, paths-filter, rust-cache saved only on main. | 0004 §6 |
| BD-m5 | BD | MINOR | Accepted. PG 18 in compose/CI; SQL limited to 16+ features. | 0003 §4 |
| BD-m6 | BD | MINOR | Accepted. `DATABASE_URL` everywhere, port 54329, healthcheck, Docker optional. | 0003 §12 |
| BD-m7 | BD | MINOR | Accepted. Server WS pings, 2 missed → close; configurable idle shutdown. | 0003 §2, §8 |
| BD-m8 | BD | MINOR | Accepted. SIGTERM flush, close 1012, `/healthz`, `/readyz`. | 0003 §8 |
| BD-m9 | BD | MINOR | Accepted. Metric names and spans; never log tokens or payloads. | 0003 §9 |
| BD-m10 | BD | MINOR | Accepted. Awareness through the actor, never the writer. | 0003 §6 |
| BD-m11 | BD | MINOR | Accepted as default (VPS + compose + Caddy), revisit at phase-2 start. Dockerfile details (cargo-chef, GHCR release) deferred to phase 2. | 0003 options, open questions |
| BD-m12 | BD | MINOR | Accepted (same as DA-m11a). | 0004 §1 |
| BD-m13 | BD | MINOR | Accepted. 2^53-1 bound on decode in Rust; vectors at 2^53-1 and 2^53. | 0002 §10-11 |
| BD-m14 | BD | MINOR | Accepted. Differential codec fuzz in the phase-2 nightly. | 0002 §11; 0004 §6 |
| FQ-F1 | FQ | BLOCKER | Accepted. Implicit roots, OpId container IDs, dead containers kept, quiescence invariant, generator bias. | 0001 §5-6; 0006 §3, §4.4, §6 |
| FQ-F2 | FQ | BLOCKER | Accepted. New ADR 0005 (transact, commit-time IDs, atomic apply, events, version, reentrancy, debug checks). | 0005 |
| FQ-F3 | FQ | BLOCKER | Accepted with one variation: a single float64 type (DA-B2) instead of int/float tagging, because JS cannot tell `1` from `1.0`. -0 is normalised. UTF-8 key order, lone surrogates rejected, minimal LEB128, inclusion list defined. | 0001 §7-8; 0002 §10 |
| FQ-F4 | FQ | MAJOR | Accepted. `xy`, `size` and `parentZ` registers; a property test. | 0001 §9; 0006 §4.10 |
| FQ-F5 | FQ | MAJOR | Accepted. Write policy and op-budget test. | 0005 §9; 0006 §10 |
| FQ-F6 | FQ | MAJOR | Accepted (merged with DA-M5). | 0001 §10 |
| FQ-F7a | FQ | MAJOR | Accepted. Undo hooks: `origin`, `TxnResult.before`, `setRef` to resurrect. | 0005 §3; 0001 §5 |
| FQ-F7b | FQ | MAJOR | Deferred to phase 4: undo policy under concurrency ("revert only if still mine"). | 0005 open questions |
| FQ-F8 | FQ | MAJOR | Accepted. Parent pointer + read-model cycle breaking reserved now; built in phase 3. | 0001 §11; 0006 §4.14 |
| FQ-F9 | FQ | MAJOR | Accepted. clientId generated in memory, never from sessionStorage; Web Locks in phase 4; duplicate-tab E2E. | 0001 §4; 0006 §10 |
| FQ-F10 | FQ | MAJOR | Accepted. Convergence under any order with duplicates; invariant list expanded. | 0001 invariants; 0006 §4 |
| FQ-F11 | FQ | MAJOR | Accepted. Forward/backward run contiguity + paper examples. | 0006 §4.11 |
| FQ-F12 | FQ | MAJOR | Accepted. Naive FugueMax oracle; Yjs as a partial oracle only. | 0006 §5 |
| FQ-F13 | FQ | MAJOR | Accepted. Scenario JSON, relative refs, network model, corpus, replay command. | 0006 §1-2, §8 |
| FQ-F14 | FQ | MAJOR | Accepted. Small-scope bias, coverage labels with minimums, about 10 mutants. | 0006 §3, §6-7 |
| FQ-F15 | FQ | MAJOR | Accepted. Injected clientId/RNG/clock; grep check. | 0005 §1, §8; 0004 §4 |
| FQ-F16 | FQ | MAJOR | Accepted. valid/invalid/golden vectors, string integers, f64 bit patterns, canonical re-encode (phase 2; golden states in phase 1). | 0002 §11; 0006 §5 |
| FQ-F17 | FQ | MINOR | Accepted as binding guidance for phase 3: scene mirror outside React, per-shape selectors. | 0005 §9 |
| FQ-F18 | FQ | MINOR | Deferred to phase 3 (world-coordinate cursors, relative carets). Explicit leave (`null`) and 30 Hz throttle accepted now. | 0002 §9; 0005 §9, open questions |
| FQ-F19 | FQ | MINOR | Deferred to phase 3: text element unit and IME (leaning UTF-16, never split surrogates). | 0001 open questions |
| FQ-F20 | FQ | MINOR | Accepted. 4 shards, < 3 min, size mix, throughput warning. | 0006 §3, §9; 0004 §6 |
| FQ-F21 | FQ | MINOR | Deferred to phase 3: Playwright multi-context E2E (outline recorded). | 0006 §10; 0004 §6 |
| FQ-F22 | FQ | MINOR | Accepted. Vite kept; browser mode (phase 3) and COOP/COEP (phase 5) noted. | 0004 §6 |
| FQ-F23 | FQ | MINOR | Accepted. Mitigated by the wall-clock-bounded Lamport (DA-M7) and documented as a consequence. | 0001 §2, consequences |

## Totals

80 rows: **73 accepted**, **2 rejected** (DA-m4b, DA-m11b), **5 deferred** (BD-M12b, FQ-F7b, FQ-F18,
FQ-F19, FQ-F21). All 10 BLOCKERs (DA-B1-B4, BD-B1-B3, FQ-F1-F3) are accepted and resolved.
