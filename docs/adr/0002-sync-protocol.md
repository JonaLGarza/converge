# ADR 0002: Sync protocol, wire encoding and cross-language types

- Status: Accepted (2026-12-14). Accepted for phase 2; revisit before implementation.
  Decisions 1-4 constrain the phase-1 core and are binding now.
- Review history: Proposed 2026-12-14; revised after three reviews (`reviews/resolution.md`).
- Depends on: ADR 0001, ADR 0005.

## Context

Clients run the TypeScript CRDT core; the sync server is Rust. We need catch-up after offline periods,
low-latency live updates, a compact binary format and a single source of truth for byte layouts in
two languages. The key question: **does the Rust server need CRDT semantics?**

## Options considered

| Concern | Options | Outcome |
|---|---|---|
| Replication | Pure op-based with causal broadcast (needs exactly-once delivery); pure state-based (ships the whole doc); **delta updates of blocks + catch-up cursor** | Delta updates: idempotent, tolerate duplicates and reordering |
| Catch-up key | Full state vectors on every connect (grow with every page visit, because clientIds are per session); **server `seq` cursor + SV only for the client's own clientIds** | Seq cursor |
| Overlaps and gaps | Sliceable payloads (per-op offset table); **strict contiguity, reject otherwise, client re-slices** | Reject: the client owns the CRDT and can re-encode; the server stays simple |
| Encoding | Protobuf (no run-length, not canonical); CBOR/MessagePack (per-field overhead, canonical form is opt-in); **custom LEB128** | Custom, minimal-varint canonical |
| Shared types | Schema codegen (does not describe the layout); ts-rs/typeshare (types, not bytes); **SPEC.md + conformance vectors** | Spec + vectors |
| Server role | CRDT-aware (Rust port or WASM of the core); **relay + log store that parses only block headers** | Relay |

## Decision

### Binding for phase 1 (core update format)

1. An **update** is a list of **blocks**:
   `Block = { clientId, startCounter, len, lamportStart, payload }`. The payload holds `len` ops in
   counter order. Every mutation, deletes included, is an op inside a block (ADR 0001 §3).
2. The core exposes `encodeUpdateFrom(sv)`. It always produces blocks **aligned to the given state
   vector**: for each client, `startCounter == sv[client]`. One local transaction is one block.
3. Applying an update is idempotent and handles any overlap with what the replica already has. The
   replica skips the known prefix, which it can do because it understands the payload.
4. The phase-1 testkit includes a **relay model**: a TS function with the exact server ingest and
   selection rules below. Convergence scenarios also run through it, so a violation of §3 of ADR 0001
   fails the phase-1 gate.

### Phase 2 (wire protocol)

5. **The server is not CRDT-aware.** It parses block headers only. Payloads are opaque.
   Compaction runs `packages/core` in a Node compactor (ADR 0003). It is never re-implemented in Rust.
6. **Ingest rule, per block**, against the room's `pending_sv` (ADR 0003):

   | Condition | Action |
   |---|---|
   | `start + len <= sv[c]` | drop (duplicate) |
   | `start == sv[c]` | accept |
   | `start < sv[c] < start + len` (partial overlap) or `start > sv[c]` (gap) | reject the whole batch: `Error(NON_CONTIGUOUS, client, sv[c])`, connection stays open |

   After a rejection, the client re-encodes with `encodeUpdateFrom` from the returned SV.
   Unacked batches are **never resent byte-identically**; they are always re-encoded from the
   server SV.
7. **Clock and identity bounds** (envelope-only checks):
   - `lamportStart + len <= serverNowMs + 10 min`, otherwise reject (prevents Lamport inflation).
   - A `clientId` is bound to the JWT `sub` that first used it, and foreign clientIds are rejected.
   - Awareness for a clientId not bound to the session is rejected.
8. **Transport.**
   - Endpoint: `GET /v1/rooms/{roomId}/ws`, WebSocket subprotocol `converge.v1`.
   - The roomId is in the path for L7 routing. The token is sent in `Hello`, never in the URL.
   - Version negotiation is done by the subprotocol. The `"CV"` magic bytes and format version
     appear only on persisted artifacts (snapshots, files), not on every frame.
   - Every frame starts with `msgType: u8`.
9. **Messages (v1):**

   | Type | Dir | Body |
   |---|---|---|
   | `Hello` | C→S | roomId, token, `lastSeenSeq?`, `ownClientIds[]` |
   | `SyncPart` | S→C | `snapshot? {uptoSeq, sv, payload}`, blocks with `seq > lastSeenSeq`, each tagged with seq; ≤ 256 KiB per frame |
   | `SyncDone` | S→C | `headSeq`, server SV entries for `ownClientIds` |
   | `Update` | C→S | `batchId`, blocks; ≤ 1 MiB (the client splits larger uploads) |
   | `Update` | S→C | `seq`, blocks (broadcast, only after the blocks are durable) |
   | `Ack` | S→C | `batchId`, `seq` |
   | `Awareness` | both | clientId, clock, length-prefixed UTF-8 JSON ≤ 4 KiB; `null` = leave; never persisted |
   | `Ping`/`Pong` | both | nonce |
   | `Error` | S→C | code enum, message |

   **Cursor rule:** the server writes durable updates and acks to each socket in seq order. A
   client may therefore advance `lastSeenSeq` to the max seq it has integrated on a connection
   that started with `SyncDone`. After `SyncDone`, the client uploads its own ops from the returned
   SV entries. Full state vectors are used only for snapshots and compaction.
10. **Encoding.**
    - Unsigned LEB128, which must be **minimal**; decoders reject overlong forms. JS uses
      arithmetic, not bitwise operators, for values ≥ 2^31.
    - Integers are bounded to `2^53-1`. Both decoders reject larger values.
    - float64 little-endian; length-prefixed UTF-8 strings and bytes, with invalid UTF-8 rejected.
    - A length prefix larger than the remaining input is an error, never an allocation.
    - Decoders are total: they return a typed error and never throw or panic.
11. **Single source of truth: `packages/protocol/SPEC.md` + `packages/protocol/vectors/`.**
    - Vector kinds:
      - `valid`: `{name, hex, decoded}`, and both languages must re-encode it to the same `hex`.
      - `invalid`: `{name, hex, error}`.
      - `golden-state`: an op script and the `encodeState` hex it must produce.
    - Values in JSON:
      - integers are decimal strings
      - bytes are hex
      - floats are `{"f64": "<16 hex digits>"}`
    - Must-reject cases: truncated input, overlong LEB128, varint longer than 10 bytes, values above
      2^53-1, unknown msgType, invalid UTF-8, length overflow, `len = 0`, trailing bytes.
    - Edge-case vectors are generated by a script, committed, and append-only from then on.
    - Each harness enumerates the vector directory and writes a manifest of what it passed. CI diffs
      both manifests against the directory listing.
    - Nightly: differential fuzzing (TS-generated frames decoded and re-encoded by a Rust CLI).

## Consequences

- Positive: one CRDT implementation, and a server that only does protocol and storage.
- Positive: a single contiguity rule makes the server SV exact and makes duplicate storage
  impossible (also enforced by a DB constraint in ADR 0003).
- Positive: connect cost does not depend on how many historical sessions a room has had.
- Negative: an editor-role client can still store semantically invalid payloads. Clients must
  survive them (fuzzed decoder; buffer cap from ADR 0001 §6). This is a documented trust boundary.
- Negative: two hand-written codecs, which the vectors, manifests and differential fuzzing mitigate.

## Open questions

- permessage-deflate vs app-level compression for large `SyncPart` frames.
- A separate channel for awareness if head-of-line blocking shows up in measurements.
