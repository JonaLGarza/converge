# Review: ADRs 0001-0004 from the backend (Rust) + DevOps seat

- Reviewer: backend/devops agent
- Date: 2026-12-14
- Scope: ADR 0002 (protocol), 0003 (server/persistence), 0004 (tooling/CI); 0001 only where it constrains the server.
- Verdict: **Approve 0003/0004 after the BLOCKERs below are resolved; 0002 needs two normative additions before the Rust codec is written.**
  The relay + log-store split is the right call for the budget. Most findings are about making the
  "server is not CRDT-aware" contract *precise enough to be correct*, and about operational gaps.

## Verified environment and version facts (checked 2026-12-14)

| Item | This sandbox | Upstream today | Impact on ADRs |
|---|---|---|---|
| Node | v22.23.5 | 26.15.0 "Lithium" = **Active LTS since 2026-10-28**; 24.24.0 "Krypton" = **Maintenance since 2026-10-20** (EOL 2028-04-30); 22 EOL 2027-04-30 (nodejs/Release schedule.json) | ADR 0004 §6 "24 is Active LTS" is **out of date**. See M-12. |
| pnpm | 10.28.0 | latest 12.29.0; 10.x line still published (10.34.10), 11.29.1 | "pnpm 10.x" is two majors behind. |
| TypeScript | n/a | `typescript@latest` = **7.0.2** | ADR's "evaluate TS 7 once stable" premise has changed; frontend's call, flagged only. |
| Turbo / Biome | n/a | 2.11.14 / 2.6.11 | OK ("Biome 2" holds). |
| Rust | cargo/rustc **1.97.0** | stable **1.100.1** (2026-11-25) | Pin 1.100.x in `rust-toolchain.toml`; local toolchains auto-install via rustup. Edition 2024 OK (>= 1.85). |
| axum | - | 0.8.9 (MSRV 1.80) | OK. |
| tokio | - | 1.54.2 | OK (pin `1`, LTS-style minor not needed). |
| sqlx | - | **0.9.1** (MSRV **1.94**) | ADR does not pin; use 0.9 (not 0.8). Offline mode still `.sqlx/` + `cargo sqlx prepare`. |
| tower-http / tokio-tungstenite | - | 0.7.1 / 0.30.0 | axum re-exports its ws; do not depend on tungstenite directly. |
| jsonwebtoken | - | 12.0.0 | Supports HS256 and EdDSA. |
| metrics-exporter-prometheus / proptest | - | 0.19.0 / 1.12.0 | OK. |
| Postgres | psql 16.15, native cluster 16/main present (down) | **19.0 released 2026-11-19**; 18.7 current; 17.12 | ADR pins 17. See m-5. |
| Docker | CLI 29.10.1, Compose v5.8.1, **no daemon** | - | `docker compose` cannot run in this sandbox; dev/test must also work against a plain `DATABASE_URL`. See M-11. |

## BLOCKER

### B-1. The server's "what is the client missing" is only correct if *every* state change consumes counters. Make that normative.

ADR 0002 lets the server compute catch-up from `(clientId, startCounter, len)` headers. That works
**only** if deletes, map writes, map-key tombstones and shape deletions are all ops with their own
`OpId` that consume counters (ADR 0001 §4 implies it: "every op consumes exactly one or `len` values").
If `packages/core` adopts the Yjs model, where deletions travel as a **DeleteSet that consumes no
clock**, then a delete is invisible to the state vector: the server cannot tell a client lacks it, a
`Hello(SV)` catch-up silently omits it, and replicas diverge forever with identical SVs. This is the
single most likely cross-team bug because it is natural for the core author to copy Yjs.
**Change:** ADR 0002 §1-2 gets a normative rule: "Every mutation, including list deletes (a delete
op carries its own `OpId` and references the deleted range), map writes and tombstones, is an op with a
contiguous counter range inside some Block. There is no out-of-band delete set." Add a convergence
property in testkit that syncs *only* via the server's block-selection function (a TS port of the
`blocks_after(sv)` logic, or the real server in the e2e job) so a violation fails the phase-1/2 gate.

### B-2. Ack-after-dedup can acknowledge data that is not durable (and "pending" vs "durable" SV is undefined).

§3 of ADR 0003 drops already-known blocks *before* the group commit, using the in-memory SV, which
is updated *after* commit. Two consequences:

1. If the in-memory SV is checked, a batch whose blocks are currently in an **uncommitted** group is
   not seen as known, so it is written twice (harmless only if the DB enforces uniqueness, which the
   schema does not; see M-6).
2. If instead a "pending SV" is used for dedup, a fully-duplicate batch would be acked immediately
   while the original copy is still in flight: if that commit then fails or the process dies, the
   client has an `Ack` for data that is not on disk. That breaks the headline "Ack implies durable"
   contract and the kill-the-server test will be flaky rather than red.
   **Change:** specify two SVs in the actor: `pending_sv` (dedup + seq assignment) and `durable_sv`
   (catch-up responses and `SyncResponse.serverSV`). An `Ack` for a batch is sent only when
   `durable_sv` covers every block of that batch (i.e. wait on the commit ticket of the group that first
   introduced them). Catch-up never serves a block that is not yet durable.

### B-3. Committing inside the actor contradicts "never block the actor".

If the actor awaits the Postgres transaction (plus the ~5 ms group window), every `Hello`, awareness
frame and update for that room stalls for commit latency; at 50 editors this is the p99 budget.
**Change:** pipeline it. Actor validates, assigns `seq` in memory, pushes to a per-room (or global,
sharded) **writer task** and continues. The writer does group commit and returns `Committed{upto_seq}`
to the actor's inbox; the actor then advances `durable_sv`, broadcasts and acks **in seq order**.
This preserves commit-before-broadcast and makes the group-commit window a writer concern. Document
that a failed commit poisons the room actor (stop, close sessions with `Error(INTERNAL)`, reload from
DB on next join) rather than trying to roll back in-memory state.

## MAJOR

### M-1. Ingest rule for gaps and partial overlaps is undefined; the SV can become inexact.

"Counters not regressing" does not say what happens to a block with `start > sv[client]` (gap) or
`start < sv[client] < start+len` (partial overlap). Accepting a gap makes the server SV a lie
(`nextCounter` no longer means "have everything below"); storing partial overlaps stores the same op
twice and violates the "duplicates never change the stored log" property.
**Change:** normative server rule per block: `end <= sv` → drop; `start == sv` → accept;
`start < sv < end` or `start > sv` → reject the batch with `Error(NON_CONTIGUOUS, client, sv)` (no
close), and the client re-slices from the server SV (it has the CRDT, the server does not). Give the
client codec a `encodeBlocksFrom(sv)` that always produces aligned blocks. Add conformance vectors and
server tests for each case.

### M-2. Snapshots are not representable in the v1 wire protocol, and compaction cannot GC tombstones.

`SyncResponse` carries "missing blocks". Once phase 4 snapshots exist, a client whose SV is older
than the snapshot must receive the **opaque snapshot** (the server cannot slice it), which needs a
distinct field; adding it later means a `formatVersion` bump. Separately, with per-session clientIds
(ADR 0001) the set of replicas is unbounded, so "causal stability" for tombstone GC is never
observable by the server; a snapshot that drops tombstones cannot be merged with an offline client
whose ops reference those origins.
**Change:** (a) v1 `SyncResponse = { snapshot?: {uptoSeq, sv, payload}, blocks[], serverSV }`,
snapshot always applied as a normal idempotent update; (b) ADR 0003/0001 state that phase-4 compaction
**merges blocks without removing tombstones** (content already dropped per ADR 0001 §5); real GC needs
an epoch/rebase design in its own ADR.

### M-3. The compactor (TS code) has no deployment or concurrency story.

"A Node compactor worker" is the only component that runs CRDT logic server-side. Unanswered: where it
runs, how it is triggered, how it avoids racing a second compactor, how it relates to live actors.
**Change (record now, build in phase 4):** `apps/compactor` (Node, depends on `@converge/core` + `pg`),
shipped as a second image from the same repo. Runs as a scheduled job (cron/systemd timer/Fly
scheduled machine), picks rooms with `blocks since last snapshot > N`, takes
`pg_try_advisory_xact_lock(hashtext(room_id))`, reads blocks `<= upto_seq`, verifies
`encodeState(merge(snapshot)) == encodeState(merge(blocks))`, inserts the snapshot with
`payload_format_version`, and never deletes blocks in the same step (block pruning is a separate,
retention-gated job). Live actors are unaffected because the log is append-only; an actor picks up the
newer snapshot only on next load. Requires core to expose a stable `mergeUpdates()`.

### M-4. Large `SyncResponse` frames and the 1 MiB limit.

Catch-up for a large room is one frame, potentially many MiB, while uploads are capped at 1 MiB and
the outbound queue counts frames, not bytes. One giant frame also head-of-line-blocks awareness.
Offline clients with > 1 MiB of edits have no defined behaviour.
**Change:** `SyncResponse` is chunked (`SyncResponsePart{index, last}` or repeated `Update`s
followed by `SyncDone{serverSV}`), each <= 256 KiB; clients split uploads into <= 1 MiB `Update`s
(spec it). Configure axum `WebSocketUpgrade::max_message_size`/`max_frame_size` to the protocol limits
so oversize frames are rejected before allocation. Make the outbound bound **bytes** (e.g. 4 MiB) and
frames.

### M-5. Backpressure: awareness must be lossy, and inbound needs rate limits.

Counting awareness frames toward the 256-frame bound will disconnect clients for cursor spam.
**Change:** per session keep a coalescing slot `latest_awareness_by_client` (overwrite, not queue);
only document data counts toward `SLOW_CONSUMER`. Room inbox `mpsc` bounded (e.g. 1024); socket reader
awaits `send`, giving TCP backpressure to the noisy writer only. Per-session token bucket (updates/s,
bytes/s, awareness <= 30 Hz) because the demo is public. Bind `clientId` to the session at `Hello`;
reject `Awareness` for other clientIds (spoofing).

### M-6. Schema does not enforce idempotence; add constraints and metadata.

- `UNIQUE (room_id, client_id, start_counter)` instead of a plain index: with M-1 that makes
  duplicate storage impossible at the DB level, which is what the property test asserts.
- `CHECK (len > 0)`, `CHECK (start_counter >= 0)`; `client_id bigint` is fine (53-bit).
- `snapshots`: `PRIMARY KEY (room_id, upto_seq)`, `payload_format_version smallint not null`,
  FK to `rooms ON DELETE CASCADE` on both child tables (retention of demo rooms).
- Drop `rooms.last_seq` (hot-row UPDATE per commit, contention with the writer); derive with
  `SELECT max(seq)` on room load. `pk(room_id, seq)` doubles as a fencing check if two actors ever own
  one room after scale-out (second insert fails loudly).
- `rooms.last_active_at` for the TTL job; `room_id` constrained (`CHECK (room_id ~ '^[A-Za-z0-9_-]{1,64}$')`).
- Seq is gap-tolerant (failed group commits burn seqs); say so, and say what clients use `Ack.seq` for
  (proposal: nothing semantic in v1; it is a debug/ordering aid. Or drop it).

### M-7. Room cache memory: "blocks cached in memory while active" is unbounded.

1,000 idle rooms each holding a full uncompacted log can exhaust a small VM before phase 4 exists.
**Change:** cache only the SV + a per-client index `(client, start, len, seq)`; fetch payloads for
catch-up from Postgres with `WHERE room_id=$1 AND seq = ANY($2)` (or a range scan). Optional LRU of
recent payloads with a global byte budget. Metrics: `room_cache_bytes`, `room_blocks_total`.

### M-8. Token issuance has no home: the web app is a static Vite SPA.

ADR 0003 §7 says "the web app issues a short-lived JWT ... signed with a server-shared secret", but
ADR 0004 makes `apps/web` a client-only SPA with no backend to hold a secret.
**Change:** sync-server exposes `POST /api/rooms` (create room, return an edit capability) and
`POST /api/rooms/{id}/token` (exchange capability/share link for a short-lived JWT). Also: check the
WebSocket `Origin` header (cross-site WebSocket hijacking), 10 s deadline for `Hello`, cap on
un-authenticated sockets.

### M-9. Put `roomId` in the WebSocket URL, not only in `Hello`.

The documented scale-out path is "route by roomId", but an L7 balancer cannot read a binary `Hello`.
**Change:** `GET /v1/rooms/{roomId}/ws` (token stays in `Hello`, as ADR 0003 rightly wants). `Hello`
keeps `roomId` and the server checks it matches the path. Cheap now, a protocol migration later.

### M-10. Conformance vectors: JSON cannot carry the values the codec must round-trip; no negative vectors.

`decoded` as JSON loses `float64` NaN/-0.0/+-Inf, ints above 2^53 (u64 headers in Rust), and bytes.
"Fails if vector counts differ" is weaker than "every vector ran".
**Change:** SPEC.md defines the vector JSON conventions: integers as decimal strings when > 2^53-1,
bytes as hex, floats as `{"f64": "<16 hex digits of the bit pattern>"}`. Add `vectors/invalid/*.json`
(`{hex, error}`) for must-reject inputs (truncated varint, **non-canonical/overlong LEB128**,
unknown version/type, length overflow, 11-byte varint). Decide canonicality: decoders **reject**
non-minimal varints (keeps byte-equality meaningful). Each harness enumerates the directory itself
and writes a manifest of vector names it passed; the CI step diffs the two manifests against the
directory listing (no counts). Rust: `#![forbid(unsafe_code)]`, decoder returns `Result`, never
panics (fuzz target asserts it).

### M-11. CI is missing the cross-language end-to-end job (the phase-2 gate).

The phase-2 gate (N TS clients vs the real server, kills/restarts) needs Node + cargo + Postgres in one
job; no job in ADR 0004 §7 provides that.
**Change:** add `e2e` job: needs `rust` build artifact (upload the debug binary from `rust`, or build
with rust-cache), Postgres service, pnpm install, `pnpm test:e2e` which spawns/kills the binary.
Also: the `conformance` job duplicates both toolchains' setup; fold vector tests into `ts` and `rust`
and keep only the cheap manifest-diff as a final job.

### M-12. Node version target is wrong as of today.

Node 24 entered Maintenance LTS on 2026-10-20; **Node 26 is Active LTS** (since 2026-10-28, EOL
2029-04-30). The brief's Node 22 is in maintenance with EOL 2027-04-30, which is inside the project's
horizon. **Change:** target Node 26 in `.nvmrc`/`engines`, CI matrix `[24, 26]` for `packages/*`
(library consumers), single 26 for apps and the compactor image. Re-check pnpm major (12.x is current;
10.x works but is two majors behind) at scaffold time; keep `pnpm/action-setup` (no Corepack).

## MINOR

- **m-1. sqlx offline drift.** Commit `.sqlx/`; in the `rust` job run `cargo sqlx prepare --workspace --check`
  against the Postgres service so stale query metadata fails CI. Use `#[sqlx::test]` (per-test DB,
  migrations applied) and embed migrations with `sqlx::migrate!()` run at startup (single node).
  Pin `sqlx = { version = "0.9", default-features = false, features = ["runtime-tokio", "tls-rustls", "postgres", "macros", "migrate"] }`;
  sqlx 0.9 MSRV is 1.94, so pin toolchain >= that (proposal 1.100).
- **m-2. cargo-fuzz needs nightly** while `rust-toolchain.toml` pins stable: nightly job uses
  `cargo +nightly fuzz`, and `fuzz/` is excluded from the workspace (`exclude = ["crates/converge-protocol/fuzz"]`).
  Cache the corpus with `actions/cache`; upload crashes as artifacts.
- **m-3. Nightly on a part-time public repo.** GitHub disables scheduled workflows after 60 days with
  no repo activity, and a red nightly nobody sees is useless. Have the nightly open/update an issue on
  failure (`gh issue create` with the seed), and shard the 1M-scenario run (matrix of 8, each with a
  seed range) to stay far below the 6 h job cap.
- **m-4. CI time budget.** State one: PR wall clock <= 8 min. `ts` and `rust` in parallel; convergence
  10k <= 3 min (shard if exceeded); `Swatinem/rust-cache` keyed on `Cargo.lock` + toolchain, `save-if`
  only on `main` to avoid cache thrash from PRs. Use `dorny/paths-filter` to skip `rust`/`e2e` on
  docs-only PRs, with an always-running aggregator job as the single required check.
- **m-5. Postgres version.** 19.0 shipped 2026-11-19 (x.0, managed providers lag); 18.7 is the safe
  current major. Use **18** in compose/CI and keep SQL to features available in 16+ so the native PG16
  in this sandbox and any managed host work. Avoid PG18-only `uuidv7()` in migrations.
- **m-6. Local dev without Docker.** This sandbox has the Docker CLI but no daemon, plus a native PG16
  cluster on 5432. Compose should map Postgres to **54329** (no clash with a native server), include a
  `pg_isready` healthcheck so `docker compose up -d --wait` works, and `just dev-db`/`pnpm db:up` must be
  optional: every test reads `DATABASE_URL`, documented in AGENTS.md with a native-Postgres fallback.
- **m-7. Liveness.** Browsers cannot send WS ping frames; keep app-level `Ping/Pong`, but the server
  also sends WS pings every 20 s and closes after 2 missed (half-open TCP from mobile clients holds actor
  slots). Idle-room actor shutdown at 60 s is fine; make it configurable.
- **m-8. Graceful shutdown** (matters for every deploy): on SIGTERM stop accepting, let writers flush the
  current group commit, send close code 1012 (service restart) so clients reconnect with backoff+jitter.
  `/healthz` (process) and `/readyz` (DB reachable, migrations applied).
- **m-9. Observability specifics.** Metric names now: `ws_sessions`, `rooms_active`, `update_bytes_total`,
  `commit_latency_seconds` (histogram), `group_commit_size`, `slow_consumer_disconnects_total`,
  `room_blocks_total`. `tracing` span per room actor with `room_id`; never log tokens or payloads.
- **m-10. Awareness path** (ADR 0003 open question): keep it through the actor (ordering with joins/leaves
  is simpler) but never touch the writer; with M-5 coalescing the latency cost is negligible.
- **m-11. Deployment target: decide now, it shapes the Dockerfile.** Proposal: one small VPS (e.g. a
  2 vCPU/4 GB Hetzner/OVH class box) running `docker compose` with Caddy (TLS + WS proxy), sync-server,
  Postgres 18 and the compactor timer; nightly `pg_dump` to object storage. Cheapest predictable bill for a
  portfolio, long-lived WebSockets are a non-issue, everything is reproducible from the repo. Alternative
  if zero-ops is preferred: Fly.io machine + Neon/managed Postgres, but serverless Postgres adds network
  latency to every group commit and cold starts to the "ack = durable" path. Image: multi-stage with
  `cargo-chef` (0.1.78) for layer caching, runtime `debian:bookworm-slim` or distroless `cc`, non-root.
  Release workflow builds and pushes to GHCR on tag.
- **m-12. `docs/protocol` symlink** breaks on Windows checkouts without `core.symlinks`; use a short
  markdown file that links to `packages/protocol/SPEC.md`.
- **m-13. Integer widths in the Rust codec.** `clientId` must be validated `<= 2^53-1` on decode (TS
  cannot represent more); counters/lamport as `u64` with the same bound; vectors at 2^53-1 and 2^53.
- **m-14. Differential codec fuzz (nice to have).** A tiny `converge-protocol` CLI (`decode < hex`) lets
  the TS fast-check fuzzer compare both decoders on the same random bytes in the nightly job.

## What I agree with (no change)

axum + tokio + sqlx + tracing is the right mainstream stack; actor-per-room with mpsc; commit-before-
broadcast; JWT in `Hello` rather than URL; Postgres over SQLite for the portfolio story; spec + vectors
over codegen; Turbo not orchestrating Cargo; `pnpm/action-setup` instead of Corepack.
