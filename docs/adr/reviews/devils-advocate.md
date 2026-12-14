# Devil's advocate review: ADR 0001-0004

- Reviewer: devil's advocate agent
- Date: 2026-12-14
- Scope: ADR 0001 (CRDT), 0002 (protocol), 0003 (server), 0004 (repo/tooling), all status *Proposed*
- Severity: **BLOCKER** = change before accepting; **MAJOR** = change, or record the risk as accepted in the ADR; **MINOR** = fix when convenient.

Overall verdict: the architecture is sound in shape (Yjs-style IDs plus state vectors, a relay server that is not CRDT-aware, conformance vectors). The problems are in the details that the phase-1 gate will hit first: the oracle, canonical bytes, map-creation semantics, and an envelope that the server cannot trim. As written, phase 1 is also about 2x too big for 6 part-time weeks (see S1).

---

## Summary table

| # | Sev | ADR / section | One-line objection |
|---|---|---|---|
| B1 | BLOCKER | 0001 Options table, Decision 1, Consequences, Invariants | Wrong oracle and wrong claim: tree Fugue is not FugueMax, and "non-interleaving" as written is not the proven property |
| B2 | BLOCKER | 0001 Decision 6, Invariants (Convergence) | Byte-identical `encodeState` is not defined as a function of the op set only (run splits, floats, int vs float) |
| B3 | BLOCKER | 0001 Decision 3 | Root and well-known container creation is unspecified; concurrent creation of `shapes` loses one replica's entire document |
| B4 | BLOCKER | 0002 Decision 3, 0003 Decision 3 | Opaque payload plus partial-overlap blocks: the server cannot dedupe or trim legitimate resends, and the gap case is unspecified |
| S1 | MAJOR (scope) | 0001 + 0002 §8 + 0004 §4/§7 | Phase 1 as specified does not fit ~6 weeks part-time |
| M1 | MAJOR | 0001 Decision 3, 0003 §3 | Drag gestures become durable LWW ops per pointermove, which floods the log, Postgres and the lamport clock |
| M2 | MAJOR | 0002 Consequences (trust), 0003 §3/§7 | Lamport inflation and clientId spoofing: one bad client wins every LWW forever |
| M3 | MAJOR | 0003 §2, §3, §6 | "Never block the actor" contradicts "commit before broadcast/ack", and there is a dedupe race during in-flight commits |
| M4 | MAJOR | 0002 §2, Consequences (SV growth) | Per-session clientIds make full state vectors in `Hello`/`SyncResponse` grow with every page visit; a seq cursor is simpler |
| M5 | MAJOR | 0001 Decision 3 (z-order) | Equal fractional keys from concurrent inserts cannot be split later (`generateKeyBetween(a, a)`) |
| M6 | MAJOR | 0001 Decision 3/5, Invariants (causal buffering) | Causal buffer vs discarded LWW losers and deleted subtrees: buffered forever, unbounded memory |
| M7 | MAJOR (accept explicitly) | 0001 Decision 2 | Pure Lamport LWW means offline edits almost always lose, even when they were made later in wall time |
| M8 | MAJOR | 0004 §6 | Factual error: Node 24 is _not_ Active LTS in Dec 2026 |
| m1-m11 | MINOR | various | Stale versions, tool claims, codec details, ops (listed at the end) |

---

## BLOCKERS

### B1. The FugueMax oracle and the non-interleaving invariant are wrong (0001)

**Claims at issue:**

- The Options table credits "Fugue / FugueMax" jointly with "Proven *maximally non-interleaving*".
- Consequences says to use a "differential test against a naive tree-based Fugue".
- Invariants says "two concurrent runs inserted at the same position are not interleaved".

**Why they are wrong:**

- Weidner & Kleppmann distinguish the two algorithms. FugueMax satisfies *maximal non-interleaving*. Plain Fugue is described as simpler but "falls slightly short" of it.
- FugueMax equals Fugue except in how it orders **right-side siblings**. Fugue orders them by ID. FugueMax orders them by the reverse of their right origins, and only then by ID. The paper gives an execution where the two produce different orders.
- So a differential test of a FugueMax list-with-origins implementation against a naive *Fugue* tree will fail on correct code, in rare multi-concurrent cases. The failures arrive late, as nightly 1M-run seeds, and look exactly like a real bug. That burns days.
- The paper also notes that the earlier formal non-interleaving definition (Kleppmann et al.) is *unsatisfiable*. The reason maximal non-interleaving was introduced is that "never interleave" cannot hold in general.
- A property test that literally asserts "two concurrent runs at the same position are never interleaved" will therefore either be vacuous (a weak generator) or fail on correct code.

**Concrete change:**

1. Pick one algorithm and name it precisely. My recommendation is **plain Fugue in tree form for phase 1**. The authors themselves argue its simpler algorithm is worth the small extra interleaving, and a tree is far easier to get right than the list-with-origins integration loop. Record FugueMax plus the origins form as a phase-3/5 optimization, checked differentially against the phase-1 tree.
2. If FugueMax stays, the oracle must be a *naive tree FugueMax*, with the reverse-right-origin sibling order, not tree Fugue.
3. Replace the invariant with testable statements:
   - (a) **forward run:** a run typed left-to-right by one replica, concurrent with other edits at the same anchor, ends up contiguous;
   - (b) **backward run:** the same for prepends;
   - (c) a regression file holding the paper's worked examples as fixed vectors.
     Do not assert general non-interleaving.
4. Also fix the claim that "Yjs had real convergence bugs over the years". Either cite a source (for example the josephg/reference-crdts fuzzing write-ups) or soften it. Unsourced claims in a public portfolio ADR are a credibility risk.

### B2. "Byte-identical state" is not yet a well-defined target (0001 Decision 6)

The gate asserts `encodeState` byte equality, but the ADR only says "deterministic for a given set of integrated ops (sorted keys, sorted clients)". Three ways equal semantic states produce different bytes:

1. **Run-length items.** In Yjs-style implementations, how items are split and merged depends on arrival order. One replica got "abc" as one block. Another got "a", then "bc", then had a later insert split the run. If `encodeState` serializes internal runs, correct replicas differ in bytes, and the gate fails on correct code.
2. **Numbers.**
   - JS has one `number` type. Decision 3 lists both `float64` and `int (safe)`, but `1` and `1.0` are indistinguishable at the API, so the type tag depends on how a value was produced or decoded.
   - `-0` vs `+0`: `Object.is` differs while `===` is equal.
   - NaN payload bits are not preserved through every JS path.
3. **What is in the state.** It is unclear whether list tombstones (ID plus origins, with content dropped), map key tombstones, *losing* child maps, and buffered-but-unintegrated ops are part of the encoding.

**Concrete change:** add a "Canonical state" subsection.

- `encodeState` is a pure function of the *set of integrated OpIds and their effects*.
- Runs are normalized: maximal merge of adjacent same-client contiguous items with the same deleted flag.
- Numbers: one numeric type (`float64` only), with `-0` normalized to `+0` and NaN either forbidden at the API or canonicalized to `0x7FF8000000000000`.
- The exact list of included structures.
- Add a property test: `encodeState(decode(encodeState(s))) == encodeState(s)`. Also run the gate across *different update batchings* of the same ops, not just different orders.

### B3. Root and well-known container creation is undefined: whole-document loss (0001 Decision 3)

`root: Map` has "well-known keys" `shapes` and `meta`, but the ADR does not say whether those child maps are *created by ops*.

**Scenario:** two replicas start a fresh doc offline. Each lazily runs `root.set("shapes", new Map())` and adds 20 shapes. Under LWW-per-key, one `shapes` map wins and the other replica's 20 shapes become unreachable. This is the classic nested-map creation conflict (well known from Automerge and Yjs user reports). It will show up in the 10k gate only if the generator creates containers. If it doesn't, the gate passes and the bug ships.

**Concrete change:**

- Root containers are **implicit**: they exist by name, with an ID derived from the name (like Yjs root types) and no creation op.
- A shape's property map is created **by the shape's own create op**, under a key equal to its globally unique `ShapeId`, so it never races.
- State explicitly whether overwriting an existing container-valued key is allowed. I suggest forbidding it in phase 1, so that containers are only created under fresh unique keys.
- Add a generator case for concurrent container creation.

### B4. The opaque payload makes partial overlaps and gaps unresolvable on the server (0002 Decision 3, 0003 Decision 3)

**Scenario:**

1. A client sends `Update{batchId=1, block(c, start=0, len=10)}`.
2. The server commits, then the socket drops before the `Ack` arrives.
3. Offline, the client types 5 more ops. Its update builder, the same code as Yjs-style "encode everything after SV", now produces `block(c, start=0, len=15)`.
4. On reconnect it uploads that block.

**What breaks:**

- The server has counters 0-9. The block partially overlaps, and the payload is opaque, so the server **cannot trim it**.
- Option (a): store the whole block. Now the log holds overlapping blocks, which contradicts 0003's "duplicate ... frames never change the stored log beyond the first copy", and catch-up re-sends 10 ops forever.
- Option (b): reject it, because "counters not regressing" fails. Then the client is stuck unless the protocol says how to recover.
- The symmetric **gap** case (`start > SV[c]`, for example after a lost batch reordering on resend) cannot be represented by a contiguous `nextCounter` SV at all.

The rule "the whole block is sent and the client discards the known prefix" covers only the server-to-client direction.

**Concrete change (choose one and spec it):**

- **(Preferred, cheap)** Make the envelope **sliceable**: each block header carries a per-op offset table, or ops are length-prefixed inside the payload. The server can then cut a block at any counter without understanding op semantics, and the server stays not CRDT-aware.
- **(Alternative)** A protocol rule: clients re-send unacked batches **byte-identical by `batchId`** and never re-block. The server rejects any partial overlap or gap with `Error(NEED_RESYNC)`, and the client then does `Hello(SV)` and re-encodes from the server SV.

Either way, write the decision into ADR 0002 now. It changes the phase-1 update encoding, so it is not a phase-2 detail.

---

## MAJOR

### S1. Scope: phase 1 is not a 6-week part-time item as specified

Rough budget: 6 weeks × 10-15 h = **60-90 hours**. Phase 1 as written includes:

| Item | Source | Realistic hours |
|---|---|---|
| ID/lamport/SV model, LWW map with nested maps and tombstones | 0001 §2-5 | 10-15 |
| FugueMax in list-with-origins form, with run-length items and splitting | 0001 §1, §4 | 20-35 (RLE splitting is where the bugs live) |
| Causal buffering with dependency tracking | 0001 Invariants | 6-10 |
| Canonical `encodeState` plus custom binary update codec (LEB128, zigzag, RLE) | 0001 §6, 0002 §5, §8 | 10-15 |
| `SPEC.md` "Payload v1" plus JSON vectors | 0002 §7-8 | 5-8 |
| testkit: scenario generator, simulated network (dup, reorder, partitions), replica harness, seed reporting | 0004 §4 | 12-20 |
| Naive oracle plus differential test | 0001, 0004 | 6-10 |
| Decoder fuzzing (TS) | 0004 §4 | 3-5 |
| Phase-0 leftovers: Turbo, Biome, boundary checker, Rust CI jobs, nightly 1M job | 0004 §7 | 6-12 |
| Debugging the first real convergence failures | n/a | 10-20 (always underestimated) |
| **Total** |  | **~90-150 h** |

That is **1.5-2.5x** over budget, even with AI assistance. Convergence debugging does not get much faster with an assistant.

**Concrete cuts (keep the 10k gate):**

1. Use the Fugue **tree form, one node per character, no run-length items** in phase 1. RLE becomes a phase-5 performance item, checked differentially against the tree. This removes the riskiest 15-25 h.
2. Phase 1 `encodeState` can be a simple canonical serialization. The **wire codec, SPEC.md byte layouts, vectors and the `converge-protocol` crate move to phase 2**, where Rust first needs them (0002's own header already says "Phase: 2 (wire protocol)").
3. Phase 0 sets up **TS CI only**. Rust CI (clippy, Postgres service, cargo-fuzz, cargo deny, the conformance job) lands with the first Rust code in phase 2.
4. The nightly 1M run starts as a manual script, not a CI cron job with artifact upload.

With these cuts, phase 1 is about 60-85 h, which is plausible.

### M1. Drag gestures will flood the durable log (0001 Decision 3, 0003 §3)

Per-property LWW makes a move one register write. A drag at 60 Hz then means 60 ops/s/user, each consuming a counter, bumping lamport, being stored in Postgres (group commit or not), and being kept forever in the block log, because the server cannot compact (0003 Consequences).

With 50 editors (the 0003 §8 target), that is 3,000 durable ops/s for one room, nearly all superseded within milliseconds. The LWW map keeps only the winner in memory, but **the log keeps every write**, so a public demo will grow its log by MBs per minute of dragging.

**Concrete change:**

- Ephemeral intermediate positions travel via `Awareness` (not persisted).
- Commit one LWW write per property on `pointerup`, or throttle to at most 5-10 Hz.
- In the core, add a local **transaction/coalescing layer**: writes to the same key inside an open transaction are merged *before* OpIds are assigned, so counters stay contiguous.
- Put this in ADR 0001, because the API shape (`doc.transact`) is a phase-1 decision.

### M2. Lamport inflation and clientId spoofing are permanent damage (0002 Consequences, 0003 §3, §7)

The trust-boundary note covers "garbage payloads", but the server *does* parse `lamportStart` and `clientId` in the envelope and validates neither.

- One buggy or malicious client that sends `lamportStart = 2^53 - 100` wins **every future LWW write in the room**. No honest client can exceed it, and the counter is near the safe-integer ceiling.
- A client can also forge blocks for another session's `clientId` (fresh counters), injecting ops attributed to someone else.
- JWT auth (phase 2) does not fix either problem: an authenticated editor can still do both.

**Concrete change:**

- The server enforces `lamportStart <= room_max_lamport + len + SLACK`, with SLACK around 1e6.
- Bind each `clientId` to the session or JWT `sub` that first used it, and reject foreign clientIds. Offline uploads from earlier sessions of the same `sub` are still allowed.
- Both checks need only envelope fields, so the server stays not CRDT-aware.

### M3. The room actor's concurrency contract is internally contradictory (0003 §2, §3, §6)

- §6 says "Never block the actor".
- §3 says the actor appends in a Postgres transaction with ~5 ms group commit, and must not broadcast or ack before commit.

If the actor awaits the commit, every `Hello`, awareness frame and catch-up for that room stalls behind DB latency. On a cheap VPS, fsync can take 5-20 ms, which eats most of the p99 < 50 ms budget.

If it doesn't await, there is a **dedupe race**. A resent block arrives while the first copy's commit is in flight, the in-memory SV ("update in-memory SV" happens *after* commit) does not cover it yet, and both copies are persisted.

**Concrete change:** specify a two-stage pipeline.

- The actor validates and dedupes against a **`pending_sv`** that is advanced synchronously, assigns `seq`, and hands the batch to a dedicated **writer task** (per room or global) that does group commit.
- Commit completions return to the actor *in seq order*, and only then are broadcasts and `Ack`s sent.
- Awareness never waits on the writer.
- Add a test: "duplicate arrives during in-flight commit → exactly one row".

### M4. State-vector growth from per-session clientIds; a seq cursor is simpler (0002 §2, Consequences)

Every tab and every reload gets a new clientId (0001 §4), and `Hello` plus `SyncResponse` carry *full* SVs. A public demo room with 20k historical visits has SVs of about 200 KB **per connect**, in both directions, before any content. Clients also keep a per-client structure for each entry. The "revisit at ~10k sessions" mitigation will trigger during the first week of a shared demo link.

**Simpler and good enough:** the server already assigns a total `seq` (0003 §2).

- `Hello{lastSeenSeq, ownSV}` → server replies with blocks where `seq > lastSeenSeq`.
- `ownSV` lists only the clientIds this client has unacked ops for, so the server can request uploads.
- Full SVs remain only for compaction and snapshots.
- Separately, reuse clientIds across reloads with a Web Locks-guarded pool (phase 4), still never shared by two live tabs.

### M5. Equal fractional keys cannot be split later (0001 Decision 3)

The ADR handles *rendering* of equal `z` via the `(z, shapeId)` tiebreak. It misses that **inserting between** two shapes with the same `z` is impossible: `generateKeyBetween(a, a)` throws in the common libraries.

**Scenario:** two users concurrently "bring to front" while one shape is on top. Both get `z = k`. A third user then drags a shape between them, and the UI either throws or silently puts it elsewhere.

**Concrete change:** generate keys as `key + randomSuffix` (jittered fractional indexing, for example 3-4 random base-62 chars per generation), so concurrently generated keys are distinct with high probability. Also define a deterministic fallback when neighbours are equal: insert relative to the `(z, shapeId)` total order by picking a key strictly between the neighbours' *extended* keys. Answer the "rebalance" open question with: no rebalance in phase 1, but measure key length in the property tests.

### M6. Causal buffering vs discarded state (0001 Decisions 2/3/5, Invariants)

- "Only the winning value is retained" plus "writes to a deleted shape's properties are still integrated" raises a question. What does an op targeting a container that lost an LWW race (or was never retained) depend on?
- If the buffer checks dependencies by *looking the target up in the structure*, ops for discarded containers wait **forever**. They never integrate, the SV never covers them, and replicas diverge on SV. A malicious or buggy peer can also fill the buffer without bound.

**Concrete change:**

- Define dependency satisfaction purely as **SV coverage of the referenced OpIds** (target container ID, origins), never as structural presence.
- An op whose target was discarded is integrated as a no-op that still advances the SV.
- Cap the buffer (count and bytes). On overflow, drop the buffer and request resync.

### M7. Offline edits systematically lose under pure Lamport LWW (0001 Decision 2), so accept this explicitly or mitigate

A client that edits offline for an hour has a low lamport. Online peers kept incrementing. On reconnect, every offline property edit that touches a key edited online in the meantime loses, even though the offline user acted *later* in wall time. For a project branded "local-first", this is the first thing a reviewer will try in the demo.

**Options:**

1. **(Cheap, no convergence risk)** Use `lamport = max(maxSeen + 1, Date.now())`. This is still a valid Lamport clock, so convergence and the tests are unaffected, and ordering becomes wall-clock-like when clocks are sane. Skewed clocks only bias who wins, never whether replicas converge. Pair it with the server-side bound from M2.
2. Keep pure Lamport and write the UX consequence into the ADR as accepted.

### M8. Node version rationale is factually wrong (0004 §6)

The ADR says "24 is Active LTS" as of Dec 2026. Per the official `nodejs/Release` `schedule.json`:

| Line | Active LTS from | Maintenance from | End of life |
|---|---|---|---|
| Node 24 |  | 2026-10-20 | 2028-04-30 |
| Node 26 | 2026-10-28 | 2027-10-20 | 2029-04-30 |

So on 2026-12-14, Node 24 is in **Maintenance LTS** and Node 26 is the Active LTS. The Node 22 EOL date (2027-04-30) in the ADR is correct.

**Concrete change:** pin **Node 26 LTS**, or keep 24 with the correct justification (maintenance support until April 2028 is enough for this project). The ADR presents this as a "challenge to the brief", so it must be right.

For reference: from 27.x, Node moves to one major release a year, and 26 is the last line under the old model. The Corepack statement is correct: Node's docs say Corepack is no longer distributed starting with v25.

---

## MINOR

- **m1 (0004 §6) TypeScript 5.9.x is two majors stale.** TypeScript 6.0 is released, and TypeScript 7.0 (native) was announced 2026-07-08. 7.0 ships **without a programmatic API** (planned for 7.1). Pin **TS 6.0** for tooling that imports `typescript` (Vitest type tests, editors). Optionally run the 7.0 `tsc` for fast `-b` type checking, which supports project references and `--builders` parallelism.
- **m2 (0004 Consequences) The Biome claim is outdated.** Biome 2 has a type-aware `noFloatingPromises` rule (nursery, since v2.0) that needs no tsc. Enable it (nursery = may change) and remove the "lacks floating promises" negative.
- **m3 (0003 §9, 0004 §6) Postgres 17.** PostgreSQL 18 has been the current major since autumn 2025. Pick 18, or state why 17 (for example, the managed host's default).
- **m4 (0003 Decision 1, Persistence) Hidden costs of Postgres plus `sqlx` offline mode for a Rust learner.**
  - Hidden costs: `cargo sqlx prepare` drift, a committed `.sqlx/` directory, a DB container in CI, and a paid managed DB for the demo.
  - The "production-shaped" and multi-node benefits are not built (§8).
  - Minimum change: a `Store` trait with an in-memory implementation for unit tests and Postgres for integration.
  - Seriously consider SQLite on a volume for the demo deployment.
- **m5 (0004 §6-7) Toolchain conflict.** `cargo-fuzz` requires nightly, while `rust-toolchain.toml` pins stable. Use `cargo +nightly fuzz` in the nightly job and document it.
- **m6 (0002 §5) 53-bit varints in JS.** JS bitwise ops are 32-bit, so the LEB128 codec must use arithmetic for values ≥ 2^31. Add vectors at 2^31, 2^32, 2^53-1 and 2^53 (must be rejected). Rust must reject values > 2^53-1 so the two sides cannot disagree.
- **m7 (0002 §5) Magic bytes on every frame.** `"CV"` on every WebSocket frame is redundant. Negotiate the version once (WS subprotocol `converge.v1` or `Hello`) and keep the magic for persisted snapshots and files.
- **m8 (0002 §6) Awareness payload format.** "Opaque JSON-ish payload" is not a byte layout. Specify it (UTF-8 JSON, length-prefixed, size cap) or it will diverge between TS and Rust.
- **m9 (0003 §7) Unauthenticated sockets.** Auth-in-`Hello` is right (no token in the URL), but add a `Hello` deadline (for example 5 s) and per-IP connection limits, because unauthenticated sockets otherwise hold actor and session resources.
- **m10 (0003 §5) Unbounded room cache.** Caching the entire block log in memory per active room has no upper bound until phase 4. Add a per-room memory cap and evict to "load on demand".
- **m11 (0004 §1) Small repo hygiene.**
  - The `docs/protocol` symlink breaks on Windows checkouts without `core.symlinks`. Use a relative markdown link instead.
  - Turborepo is optional for 4 packages: `pnpm -r` plus `tsc -b` is enough until build times hurt, so keep it only if caching pays off.

---

## What I could not break (keep these)

- A server that is not CRDT-aware, plus "compactor runs `packages/core`" (0002 §3). This is the single best scope decision.
- Per-session clientIds, never shared by live writers (0001 §4). Correct, as long as M4 handles the SV cost.
- Ack = durable plus idempotent resend (0003 Consequences), once B4 and M3 are specified.
- Conformance vectors over codegen (0002 §7).
- Auth token in `Hello`, not in the URL (0003 §7).
