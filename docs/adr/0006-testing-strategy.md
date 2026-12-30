# ADR 0006: Testing strategy and the phase-1 convergence gate

- Status: Accepted (2026-12-14)
- Review history: Created 2026-12-14 in response to review findings B1, B2, F10-F14, F20, B-1
  (`reviews/resolution.md`).
- Phase: 1 (with phase-2 and phase-3 extensions noted). Depends on ADR 0001, 0005.

## Context

The phase-1 gate is "10,000 random scenarios converge". A gate like that can pass for the wrong
reasons: a weak generator, the wrong oracle, a non-canonical encoding, or seeds that stop meaning
anything when the generator changes. This ADR defines what the gate is, how to show that it can
detect bugs, and how failures become permanent regression tests.

## Options considered

| Concern | Options | Outcome |
|---|---|---|
| Reproducer | fast-check seed + path (breaks when arbitraries change); **scenario JSON** | Scenario JSON is the reproducer; seeds only select the PR gate set |
| Shrinking | Custom shrinkers; **relative references + built-in array shrinking** | Relative references |
| Order oracle | Naive Fugue (wrong algorithm); Yjs (YATA orders differently); **naive FugueMax** | Naive FugueMax, plus Yjs as a partial oracle |
| Gate sensitivity | Trust the numbers; Stryker mutation testing (slow); **coverage labels + hand-written mutants** | Labels + mutants |

## Decision

1. **Scenario format** (`@converge/testkit`), versioned and pure JSON:
   ```ts
   type Scenario = { v: 1; replicas: number; clientIdOrder: number[]; steps: Step[] };
   type Step =
     | { t: "local"; r: number; txn: OpSpec[] }   // relative refs: { kind: "insert", at: 0.37, values }
     | { t: "deliver" | "dup" | "drop"; from: number; to: number; pick: number }
     | { t: "partition"; groups: number[][] } | { t: "heal" }
     | { t: "sync"; a: number; b: number }        // encodeUpdateFrom(sv) both ways
     | { t: "relay"; r: number }                  // upload to / catch up from the relay model
     | { t: "reload"; r: number };                // r := Doc.load(r.encodeState())
   ```
   - Positions and targets are fractions or indices taken modulo whatever is live at that point.
     Deleting earlier steps therefore never invalidates later ones, and fast-check's array shrinking
     produces minimal counterexamples.
   - The `clientIdOrder` field covers tiebreak orderings deliberately, for example replica 0 having
     the largest ID.
2. **Network model.** Each ordered pair of replicas has a queue:
   - `deliver` pops any element, so delivery is out of order and may violate causality.
   - `dup` delivers without popping.
   - `drop` discards.
   - Partitions block delivery across groups.
   - The **relay model** implements the server's exact ingest rule (contiguity, `NON_CONTIGUOUS`)
     and seq-cursor selection from ADR 0002.

   Every scenario ends with a deterministic **quiescence phase**: heal, run relay catch-up for
   everyone, then all-pairs SV sync until no state vector changes.
3. **Generator bias (small scope).**
   - Most scenarios use 2-3 replicas, 1-3 shapes, 1-3 keys, and lists of length 0-8.
   - About 30% of inserts target a hot-spot gap.
   - Ops are generated against containers that are about to die.
   - Size mix: 90% ≤ 40 steps, 9% ≤ 200, 1% ≤ 1,000.
4. **Invariants**, asserted after quiescence unless marked "every step":
   1. State vectors are equal on all replicas (checked first, to separate harness bugs from CRDT bugs).
   2. `encodeState` bytes are equal, and `encodeState(load(s)) == s`.
   3. Visible `toJSON()` is equal across replicas and equal to the visible JSON of a fresh `load`.
   4. The pending buffer is empty.
   5. Load equivalence: `load(state(A))` followed by updates X gives the same result as A followed by X.
   6. Split/merge equivalence: applying the same ops as one update, split at random counter
      boundaries, or with already-known prefixes gives the same bytes.
   7. Counter contiguity per client, via `debugCheckInvariants()`, checked every step in small
      scenarios and at the end in large ones.
   8. Sequential model equivalence: a single replica matches a plain `Map`/`Array` model, using
      `fc.commands`.
   9. LWW: the visible value is the write with the max `(lamport, clientId)`. A local `set` is visible
      immediately and beats everything the replica has seen.
   10. Intent grouping: every final `xy` is a value some replica wrote.
   11. FugueMax runs:
       - (a) a forward run typed by one replica at an anchor, concurrent with other runs at the same
         anchor, is contiguous and in typing order;
       - (b) the same for backward runs (prepends);
       - (c) the paper's worked examples as fixed cases.

       General "never interleave" is **not** asserted, because it is unsatisfiable in general.
   12. Decoder totality: arbitrary bytes give `Ok` or a typed error, never a throw, and allocation
       never exceeds the input size.
   13. Fractional keys: `between()` never throws, including with forced equal keys. Key-length
       percentiles are reported.
   14. Phase 3: acyclic render tree, identical on all replicas.
5. **Oracles.**
   - **Naive FugueMax**: a deliberately slow tree written from the paper's pseudocode, independent of
     the optimised core. It must reproduce the reverse-right-origin sibling order. Before it is
     trusted, it is validated against the paper's examples. The check compares exact visible order
     and the tombstone set.
   - **Yjs (testkit dev dependency only)**, as a partial oracle:
     - sequential histories (same visible result)
     - the visible *multiset* after any concurrent history
     - phase-5 baselines

     Yjs is never used to check concurrent order or map conflict outcomes.
   - **Golden states**: fixed op scripts mapped to expected `encodeState` hex. These catch format
     changes that affect every replica equally. The format is frozen in phase 2.
6. **Coverage labels.** The gate counts the following labels and **fails** if any falls below its
   minimum (default 5% of scenarios):
   - `concurrentSameKey`
   - `concurrentSameGap`
   - `opOnDeadContainer`
   - `outOfCausalOrder`
   - `duplicateDelivery`
   - `partialOverlapUpdate`
   - `equalZKeys`
   - `reloadMidScenario`
   - `relayNonContiguous`
7. **Mutant check** (`CONVERGE_MUTANT=<id>`, compiled only into test builds). About 10 mutants:
   - flipped LWW tiebreak
   - Lamport not bumped on receive
   - buffering skipped
   - duplicate check removed
   - FugueMax right-sibling order replaced by Fugue's
   - wrong origin side
   - unsorted `encodeState`
   - dead container discarded
   - delete without consuming a counter
   - coalescing that skips counters

   The 1k-scenario gate must fail for **every** mutant, and CI enforces this.
8. **Regression corpus.**
   - Every minimised failure is written to `packages/testkit/corpus/<date>-<slug>.json` and committed
     together with its fix.
   - `pnpm test:corpus` replays all of them on every PR.
   - Failures print `pnpm testkit replay <file>`.
   - A generator change bumps `generatorVersion` and re-baselines the seed list. The corpus is what
     preserves past bugs.
9. **CI budget.**
   - Rough cost: 10k scenarios × ~40 steps × ~2.8 replicas, plus quiescence.
   - The gate runs as 4 shards with a target **< 3 min** wall clock. Scenarios per second are printed,
     and a drop greater than 2x is a warning.
   - Soak testing (1M scenarios, random seeds) is a manual script in phase 1. It becomes a sharded
     nightly job in phase 2 (ADR 0004).
10. **Later phases.**
    - Phase 2: conformance vectors (ADR 0002 §11); the same scenarios against the real server in the `e2e` job.
    - Phase 3: Playwright with N contexts, asserting state hash, not pixels; `setOffline`; WebSocket
      routing chaos; duplicate tab; the 50-shape drag op budget.

## Implementation notes (proposed, 2026-12-30)

- **Generator.** fast-check draws about 10 array elements at most unless told otherwise, and
  `fc.double` is dense near 0. With those defaults the average scenario had 5 steps, and 92% of the
  references pointed at the first container or position. The generator sets `size: "max"` and draws
  uniform fractions. 30% of the scenarios focus on one list, with 3 or 4 replicas.
- **Unique list elements.** The runner tags every inserted value. Repeated values hide a wrong order.
- **Mutants** are injected while the gate is compiled, so the core has no mutant code. The gate checks
  that the core it runs is the one requested, and Vitest's on-disk module cache is off for it.
- **Invariant 10** (intent grouping) is covered by the exact LWW check: every visible value is the
  winning write. Invariants 11 and 12 are property tests in `packages/core/test`.
- **Scenario format.** One op was added: `{ kind: "reorder", container, at }` moves a shape in z-order,
  where `at` is a fraction or `"tie"`, the gap between two shapes with equal keys. Older v1 files stay
  valid, so the version is still 1.
- **`equalZKeys`** counts the scenarios in which a shape is dropped between two others with equal keys.
  To force such keys, the runner draws the random suffix of a z-key from two values only. New shapes go
  to the front, as on a canvas, and 20% of the scenarios focus on shapes.
- **Invariant 13.** After each move, the runner checks that the shape is where it was dropped and that no
  other shape moved. Key lengths are reported by the tests of `between()` in `packages/core/test`.

## Consequences

- Positive: a failing gate always produces a small, replayable, committed artifact.
- Positive: the mutants and labels make "the gate is meaningful" a claim backed by CI, which is
  also a strong README point.
- Negative: testkit is a substantial piece of work (about 15-25 h of the phase-1 budget).
  The scope cuts in ADR 0001 and ADR 0004 pay for it.

## Open questions

- Should the naive FugueMax oracle be the paper authors' published reference implementation (if
  its license allows) or our own transcription? Decide when phase 1 starts. Either way, the paper's
  examples must pass first.
