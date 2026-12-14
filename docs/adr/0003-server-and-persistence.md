# ADR 0003: Sync server stack, persistence, rooms and auth

- Status: Accepted (2026-12-14). Accepted for phase 2; revisit before implementation.
- Review history: Proposed 2026-12-14; revised after three reviews (`reviews/resolution.md`).
- Depends on: ADR 0002 (the server is a relay and log store, not CRDT-aware).

## Context

`apps/sync-server` is the owner's Rust stretch goal, so the stack should be mainstream and small.
The server parses block headers, appends blocks to a durable log, serves catch-up by seq cursor,
and fans out updates and awareness. It starts on a single node, without ruling out sharding by room
later. The public demo means untrusted, possibly abusive clients.

## Options considered

| Concern | Options | Outcome |
|---|---|---|
| HTTP/WS | **axum + tokio** (axum's ws); raw hyper + tungstenite (boilerplate); actix-web (different ecosystem) | axum |
| Storage | **Postgres append-only log + snapshots**; SQLite (zero-ops, weaker multi-node story); S3 files (premature) | Postgres, behind a `Store` trait with an in-memory implementation for unit tests |
| Concurrency | **Actor per room + separate writer task**; shared maps with locks | Actor + writer |
| Deploy | **Single VPS with docker compose (Caddy, server, Postgres, compactor timer)**; Fly.io + serverless Postgres (adds network latency and cold starts to every commit) | VPS, revisit at phase-2 start |

## Decision

1. **Stack.** Rust stable, edition 2024, axum, tokio, sqlx (Postgres, compile-time-checked queries,
   committed `.sqlx/` offline data), tracing (JSON logs), Prometheus metrics, jsonwebtoken, and the
   `converge-protocol` crate.
   - Pin exact crate and toolchain versions at implementation time.
   - Use `#![forbid(unsafe_code)]`.
   - The decoder returns `Result` and never panics.
2. **Room actor.**
   - It owns `pending_sv` (dedupe and seq assignment), `durable_sv`, the session list and the
     awareness table.
   - It is spawned on first join and stops after a configurable idle period (default 60 s).
   - It never awaits the database.
3. **Write pipeline** (commit before broadcast, ack means durable):
   1. The actor validates the envelope (ADR 0002 §6-7), drops duplicates against `pending_sv`,
      advances `pending_sv` synchronously, assigns `seq`, and sends the batch to the room's
      **writer task**.
   2. The writer group-commits (window around 5 ms, configurable) and returns
      `Committed{upto_seq}` to the actor's inbox.
   3. The actor advances `durable_sv`. Then, **in seq order**, it broadcasts `Update{seq}` and sends
      `Ack` to the senders.
   - A batch that is entirely duplicates is acked only after the group that first introduced those
     blocks has committed.
   - Catch-up never serves non-durable blocks.
   - A failed commit **poisons the actor**: it closes sessions with `Error(INTERNAL)` and reloads
     from the database on the next join. It never tries to roll back in-memory state.
   - Seq values may have gaps.
4. **Schema (v1)**, using `sqlx::migrate!` at startup:
   - `rooms(id text pk check (id ~ '^[A-Za-z0-9_-]{1,64}$'), created_at, last_active_at)`.
     There is no `last_seq` hot row; the server runs `max(seq)` on load.
   - `blocks`:
     - columns: `room_id fk→rooms on delete cascade`, `seq bigint`, `client_id bigint`,
       `start_counter bigint check (>= 0)`, `len int check (> 0)`, `lamport_start bigint`,
       `payload bytea`, `received_at`
     - constraints: `pk(room_id, seq)` and **`unique(room_id, client_id, start_counter)`**.
   - `snapshots(room_id fk cascade, upto_seq, state_vector bytea, payload bytea, payload_format_version smallint, created_at, pk(room_id, upto_seq))`.
   - SQL stays within Postgres 16+ features. Compose and CI use Postgres 18.
5. **Memory.** An active room caches its state vector and a block index `(client, start, len, seq)`.
   Payloads for catch-up are read from Postgres by seq range. An optional payload LRU has a global
   byte budget.
6. **Backpressure and limits.**
   - Outbound queue per session: bounded in frames *and* bytes (about 4 MiB). Overflow →
     `Error(SLOW_CONSUMER)` and close; the client resyncs.
   - Awareness uses a **coalescing slot per clientId**: it overwrites rather than queues, and never
     counts toward the slow-consumer limit.
   - Room inbox: bounded mpsc. The socket reader awaits `send`, so TCP pushes back on the noisy writer only.
   - Per-session token bucket: updates/s, bytes/s, and awareness ≤ 30 Hz.
   - Per-IP connection cap.
   - `Hello` deadline of 10 s.
   - axum `max_message_size` is set to the protocol limits.
7. **Auth.** The web app is a static SPA, so the **server issues tokens**:
   - `POST /api/rooms` creates a room and returns an edit capability.
   - `POST /api/rooms/{id}/token` exchanges a capability for a short-lived JWT (`sub`, `room`,
     `role: edit|view`, `exp`).
   - Signing is HS256 in dev and EdDSA when deployed.
   - The WebSocket `Origin` is checked.
   - The `view` role cannot send `Update`.
   - Phase 2 starts in an `--insecure-dev` mode.
8. **Liveness and shutdown.**
   - The server sends WS pings every 20 s and closes after 2 missed. App-level `Ping` is kept.
   - On SIGTERM, the server stops accepting connections, flushes writers, and closes with code 1012.
     Clients reconnect with backoff and jitter.
   - Endpoints: `/healthz` and `/readyz` (database reachable, migrations applied).
9. **Observability.**
   - Metrics: `ws_sessions`, `rooms_active`, `update_bytes_total`, `commit_latency_seconds`,
     `group_commit_size`, `slow_consumer_disconnects_total`, `room_blocks_total`.
   - One span per room actor. Tokens and payloads are never logged.
10. **Compactor (phase 4, recorded now).**
    - `apps/compactor` (Node, `@converge/core` + `pg`) runs as a scheduled job and uses
      `pg_try_advisory_xact_lock` per room.
    - It verifies `encodeState(snapshot) == encodeState(merge(blocks))` before inserting a snapshot.
    - It never deletes blocks. Pruning is a separate job gated by a retention policy.
    - It keeps tombstones (ADR 0001 §12).
11. **Scaling assumptions.**
    - Single node.
    - Targets: ≥ 50 editors in one room, ≥ 1,000 mostly idle rooms on a 2 vCPU / 4 GB VPS, and p99
      relay latency < 50 ms in localhost load tests.
    - Scale-out path (not built): route by `roomId` in the URL. `pk(room_id, seq)` makes a double
      owner fail loudly.
12. **Local dev.**
    - Every test reads `DATABASE_URL`, so a native Postgres works without Docker.
    - Compose maps Postgres to port 54329 with a `pg_isready` healthcheck.

## Consequences

- Positive: "ack = durable", idempotent ingest and a unique constraint give a delivery contract that
  is simple to test.
- Positive: the actor never blocks on I/O, so awareness latency is independent of fsync.
- Negative: two state vectors per room and an actor/writer pair add complexity. This is mitigated by
  the tests below.
- Negative: the block log grows until the phase-4 compactor exists. `room_blocks_total` is watched,
  and the drag write policy (ADR 0005) keeps the volume low.

## Testable properties (phase 2 gate)

- N TS clients run against the real server with random disconnects, server kills and restarts, and
  converge. The phase-1 harness is reused through the e2e CI job.
- Every `Ack`ed batch is present after a kill.
- A duplicate that arrives during an in-flight commit produces exactly one row and one ack after commit.
- Partial overlap and gap uploads get `NON_CONTIGUOUS`, and the client recovers.

## Open questions

- Retention policy and TTL for anonymous demo rooms.
- Whether to use managed Postgres, if the VPS backup story (nightly `pg_dump` to object storage) is not enough.
