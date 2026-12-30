# ADR 0001: CRDT algorithms, document model and identifiers

- Status: Accepted (2026-12-14)
- Review history: Proposed 2026-12-14; revised after devil's-advocate, backend/devops and frontend/QA
  reviews (see `reviews/resolution.md`); accepted 2026-12-14.
- Phase: 1 (CRDT core). Related: ADR 0005 (core API), ADR 0006 (testing strategy).

## Context

`packages/core` is a TypeScript CRDT that a collaborative canvas sits on. Canvas edits are mostly
property writes on shapes, plus create, delete and reorder. Ordered lists are needed for text and
path points, and phase 1 explicitly includes lists and maps. Phase 1 has ~60-85 hours (6 weeks
part-time) and a provable gate: **10,000 generated multi-replica scenarios converge** (ADR 0006).
We choose algorithms with short, published correctness arguments that map directly onto property tests.

## Options considered

### Sequence CRDT

| Option | Pros | Cons |
|---|---|---|
| RGA (Roh et al. 2011) | Simple, well known | Interleaves concurrent backward runs |
| YATA (Yjs) | Production-proven; left+right origins; compresses well | Integration rule is subtle and hard to verify independently; weaker non-interleaving than FugueMax |
| Fugue (Weidner & Kleppmann 2023) | Simplest tree algorithm in the paper | The paper says it falls slightly short of maximal non-interleaving |
| **FugueMax** (same paper) | Proven maximally non-interleaving; same origin model as YATA, so a later run-length form is possible | Newer, fewer production users; differs from Fugue only in right-sibling order, which the oracle must reproduce exactly |
| Eg-walker (Gentle & Kleppmann 2024) | Best memory and load-time results | Event-graph replay is far beyond the phase-1 budget |
| Logoot / LSEQ | No tombstone tree | ID growth and interleaving anomalies |

### Map register

| Option | Pros | Cons |
|---|---|---|
| **LWW by `(lamport, clientId)`, lamport lower-bounded by wall time** | Integers only; total order; offline edits made later in wall time usually win | A client with a fast clock biases who wins (never whether replicas converge); bounded server-side in phase 2 |
| Pure Lamport LWW | Simplest | Long offline sessions almost always lose, which is the first thing a reviewer tries in a local-first demo |
| HLC | Real-time-like timestamps | A separate logical/physical pair with skew rules, and no convergence benefit over the option above |
| Multi-value register | Surfaces conflicts | The UI would have to render conflicts for every property |

### Z-order

| Option | Pros | Cons |
|---|---|---|
| **Jittered fractional index inside an LWW register** | One write per move; no duplicate-on-concurrent-move | Keys grow; equal keys need handling |
| Sequence of shape IDs | Exact positional intent | Move = delete+insert duplicates shapes under concurrency without a move op |

## Decision

1. **Sequence: FugueMax, in tree form, one node per element, no run-length items in phase 1.**
   The run-length / list-with-origins form is a phase-5 optimisation, checked differentially
   against the phase-1 tree. Oracles and the testable non-interleaving statement are in ADR 0006.
2. **Map: per-key LWW register.** The winner is the max of `(lamport, clientId)`, compared
   lexicographically. On every local commit, `lamport = max(maxSeenLamport + 1, now())`, where `now`
   is the injected millisecond clock (ADR 0005). This is still a valid Lamport clock: convergence never
   depends on the clock, only who wins does. No separate wall-clock `ts` field is stored.
3. **Every mutation is an op with its own OpId and consumes counters**: inserts, list deletes (a
   delete op references the deleted element IDs), map sets and map deletes. There is **no
   out-of-band delete set**. State-vector catch-up (ADR 0002) depends on this.
4. **Identifiers.** `OpId = (clientId, counter)`.
   - `clientId`: random integer in `[1, 2^53-1]`, **generated in memory at document load** from the
     injected RNG. It is never read from sessionStorage or localStorage, because Duplicate Tab copies
     sessionStorage. Resuming a persisted clientId (phase 4) requires an exclusive `navigator.locks` lock.
   - `counter`: per client, starting at 0, contiguous. A commit of `n` ops takes `[c, c+n)`.
5. **Containers.**
   - **Root containers are implicit and named**: their ID is `("root", kind, name)`. They are never
     created by an op, so concurrent "initialisation" cannot race. The canvas uses roots
     `shapes: Map` and `meta: Map`.
   - Every non-root container's ID is the OpId of the op that created it. New containers are only
     created **under a key equal to their own ID** (`map.createMap()` returns the ID), so two
     creations never collide on a key. The API cannot write a *new* container over an existing key.
   - A map key may be set to a reference to an **existing** container. Undo uses this to resurrect a
     deleted shape (phase 4).
   - A container that is deleted, or that loses an LWW race, is a **dead container**. It is kept,
     still receives ops, is included in `encodeState`, and is never rendered.
   - Phase-1 lists hold primitive values only. Maps hold primitives or container references.
6. **Causal dependencies are satisfied by state-vector coverage** of every OpId an op references
   (target container, origins, deleted elements), never by structural presence. The pending buffer
   is capped by count and by bytes. On overflow it is cleared and the replica requests a resync.
   Invariant: at quiescence the buffer is empty.
7. **Values (canonical).** The allowed values are null, boolean, **one number type (float64)**,
   string, bytes and container reference. At the API boundary:
   - NaN and ±Infinity are rejected.
   - `-0` is normalised to `+0`.
   - Strings and keys containing lone surrogates are rejected.
   - Map keys are ordered by **UTF-8 byte order**.
8. **Canonical state.** `encodeState(doc)` is a pure function of the set of integrated OpIds and
   their effects.
   - It includes live and dead containers, list tombstones (ID and origins, without content), and
     map winners plus key tombstones.
   - It excludes the pending buffer and local-only metadata.
   - Clients and containers are sorted, and varints are minimal LEB128.
   - Phase 1 has no runs, so run splits need no normalisation.
   - This is the core's own format. The wire codec and SPEC.md come in phase 2 (ADR 0002).
9. **Canvas schema: properties grouped by user intent.** Each of these is one LWW register:
   `xy: [x, y]`, `size: [w, h]`, `parentZ: [parentId | null, zKey]`, plus independent `fill`,
   `stroke`, `opacity` and `kind`. A concurrent move and recolour both survive, and no shape ends up
   at a position nobody chose.
10. **Z-order keys.**
    - Fractional keys get a 3-character base-62 random suffix from the **injected RNG**.
    - Render order is `(zKey, shapeId)`. *Amended by ADR 0008 §1 for keys that split a tie.*
    - The `between(prevShape, nextShape)` helper takes neighbour shapes, not raw keys, and never
      throws. If the neighbours' keys are equal, it widens using the `(zKey, shapeId)` total order.
    - No rebalancing in phase 1. Key length is measured in tests.
11. **Groups (model reserved now, built in phase 3).** Parent pointers live in `parentZ`. Cycles
    caused by concurrent reparenting are broken in the **read model**: in each cycle, ignore the edge
    whose write has the lowest `(lamport, clientId)` and attach that shape to the root. This is a pure
    function of state, so convergence is unaffected and no move-tree CRDT is needed.
12. **Tombstones and GC.** List tombstones keep their ID and origins, and their content is dropped.
    Real tombstone removal needs causal stability, which an unbounded set of session clientIds
    cannot provide. Phase-4 compaction **merges without removing tombstones**. True GC needs its own ADR.

## Invariants (full list and tests in ADR 0006)

- Convergence under any delivery order, including duplicates.
- State-vector equality is checked before byte equality.
- Idempotence.
- Quiescence empties the pending buffer.
- Load equivalence.
- Update split/merge equivalence.
- Counter contiguity.
- Sequential equivalence to a plain JS Map/Array model.
- LWW correctness and local intent.
- FugueMax forward/backward run contiguity.
- Every intent-grouped position is one that some replica wrote.
- Acyclic render tree (phase 3).

## Consequences

- Positive: every piece has a short, testable correctness statement. The root and container rules
  remove the classic "concurrent init loses a document" bug by construction.
- Positive: wall-clock-bounded Lamport gives a sane offline UX without changing convergence.
- Negative: FugueMax without run-length uses one node per element, so it is memory-heavy. That is
  fine at phase-1 sizes. The phase-5 benchmarks need the run-length form.
- Negative: tombstones and dead containers grow without bound. This is documented and measured.
- Negative: concurrent writes to the same register still drop one write, which is the intended
  canvas UX. A "your offline change was overwritten" notice is a phase-4 option, using ADR 0005
  `before` values.

## Open questions

- Text element unit (phase 3). Leaning towards UTF-16 code units, with an API that never splits a
  surrogate pair and IME input committed on `compositionend`.
- Should fractional keys be rebalanced? Decide from the key-length measurements in ADR 0006.
