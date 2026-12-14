# Review: ADRs 0001-0004 from the frontend and QA side

- Reviewer: Frontend + QA lead (agent)
- Date: 2026-12-14
- Scope: mainly ADR 0001 (CRDT + canvas data model) and ADR 0004 (tooling/tests). ADRs 0002 and 0003 only where they touch the client or testing.
- Severity: **BLOCKER** = fix before the ADR is accepted or phase-1 code starts. **MAJOR** = fix in the ADR before the phase-1 gate is defined as final. **MINOR** = record it now and do it when it becomes relevant.
- The ADRs were not edited. Each finding ends with a concrete proposed change.

## Summary

The algorithm choices are sound: FugueMax, Lamport LWW maps, fractional z-order, and a Vite SPA. The gaps fall into three areas:

1. **The core's public API is missing.** There are no transactions, no events and no origins. The canvas, undo, drag coalescing and atomic multi-select all depend on that API.
2. **Container lifecycle and canonical encoding have no definition.** These are the two areas where a "10k scenarios converge" gate can pass or fail for the wrong reasons.
3. **The test strategy names the right tools but is not yet a design.** The invariant list is incomplete. The planned oracle (naive Fugue) is the wrong algorithm. Seeds are not durable reproducers, and nothing shows that the gate can detect a bug.

| # | Sev | Finding |
|---|---|---|
| F1 | BLOCKER | Nested container lifecycle is undefined: well-known roots created by LWW writes, ops sent to losing containers |
| F2 | BLOCKER | No transaction or observer API in `packages/core` |
| F3 | BLOCKER | Canonical value/state encoding is underspecified: int vs float, -0/NaN, key sort order, lone surrogates |
| F4 | MAJOR | x and y (and resize bounds, parent+z) as separate LWW registers produce positions nobody chose |
| F5 | MAJOR | Drag at 60-120 Hz produces an unbounded op log; no coalescing or preview strategy |
| F6 | MAJOR | Equal fractional keys break `generateKeyBetween` |
| F7 | MAJOR | Undo/redo (phase 4) needs hooks now: origins, captured prior values, resurrect semantics, policy |
| F8 | MAJOR | Groups: a parent pointer with deterministic cycle breaking avoids the move-tree CRDT |
| F9 | MAJOR | clientId per session can still be reused: duplicated tabs and IndexedDB in phase 4 |
| F10 | MAJOR | Invariant list is incomplete, and ADR 0001 and ADR 0004 disagree on causal delivery |
| F11 | MAJOR | Non-interleaving has no testable formulation |
| F12 | MAJOR | Wrong oracle: naive Fugue is not order-equivalent to FugueMax; Yjs can only be a partial oracle |
| F13 | MAJOR | Seeds are not durable reproducers; no regression corpus; shrinking needs relative references |
| F14 | MAJOR | Nothing shows the gate can detect bugs: no generator-bias targets, coverage labels or mutants |
| F15 | MAJOR | Core randomness and time are not injectable, so runs cannot be deterministic |
| F16 | MAJOR | Conformance vector format cannot express negative cases, u64 values or canonical re-encode |
| F17 | MINOR | React subscription pattern: the render loop should live outside React |
| F18 | MINOR | Presence/awareness details: world coordinates, explicit leave, throttling, relative text anchors |
| F19 | MINOR | Text element unit (UTF-16 vs code point) and IME handling |
| F20 | MINOR | CI time budget for the 10k gate and the 1M nightly run: sharding and size distribution |
| F21 | MINOR | E2E multi-client plan with Playwright |
| F22 | MINOR | Vite vs Next.js: agree with Vite, plus a few notes |
| F23 | MINOR | Offline Lamport behaviour should be documented as UX |

---

## Frontend lens

### F1 BLOCKER: nested container lifecycle is undefined

**Problem.** ADR 0001 defines `root: Map` with well-known keys `shapes` and `meta`, and allows values to be "nested Map/List reference" under per-key LWW. That leads to two failure modes:

1. **Concurrent root creation.** Suppose two replicas create a new document offline, or two tabs initialise one empty room before the first sync. Each writes `root.shapes = new Map()`. LWW keeps one of them. Every shape created inside the losing map disappears, on every replica. This is the classic bug that Yjs avoids with named, implicit root types.
2. **Ops sent to a losing container.** Replica A receives `setProp(shapeMap#X, ...)` before X loses an LWW race, so A integrates the op. Replica B learns first that X lost and that only "winner only retained" was stored. When B later receives an op for X, it does not know X. Causal buffering then waits forever for a parent that has been discarded. The result: the pending buffer never empties, memory leaks, and depending on the encoding, `encodeState` can differ between A and B.

**Proposed change.** Add a "Containers" section to ADR 0001:

- Root containers are **implicit and named**, with deterministic IDs such as `("root", "shapes")`. They are never created by an op. `meta` and `shapes` always exist.
- Every non-root container has the ID of the op that created it, so a container ID is an OpId.
- A container that loses an LWW race, or whose key is deleted, is kept as a **dead container**: its ID is retained and it can still receive ops. It is never discarded while it could still receive ops. Ops that target it are integrated into it or into a compact "dead" record. They are never buffered indefinitely. Whether a dead container's contents appear in `encodeState` must be specified. Recommendation: include them, because resurrection (F7) needs them.
- A shape is created exactly once by its creator: `shapes.set(newShapeId, newMap)`. The API must never write a fresh map over an existing live key. Use `getOrCreate` semantics only on roots.
- New invariant: **quiescence implies an empty pending buffer** (see F10).
- The scenario generator must bias towards concurrent creation of the same key and towards ops on containers that are about to lose (see F14).

### F2 BLOCKER: no transaction or observer API in `packages/core`

**Problem.** ADR 0001 specifies the algorithms and `encodeState`, but no API for mutating the document or observing it. The canvas cannot be designed without one. Several things depend on it:

- Drag coalescing (F5).
- Atomic multi-select moves. A remote peer must never render half of a 40-shape move.
- Undo origins (F7).
- How React subscribes.

The transaction boundary also affects the wire format: whether one transaction maps to one block or run per client, and when counters are assigned. If the transaction API is added after phase 1, the core semantics and `@converge/core` 0.x both have to change.

**Proposed change.** Add an "API surface (phase 1)" section to ADR 0001 that fixes the following:

- `doc.transact(fn, { origin?: unknown }): TxnResult`. All local mutations happen inside a transaction. Writes outside one are wrapped automatically, one transaction per call.
  - **Counters and Lamport values are assigned at commit**, not at each `set`. Repeated `set` calls on the same `(container, key)` inside one transaction collapse to one op. This is what makes F5 possible.
  - One transaction is encoded as one contiguous run per client. Receivers apply an update **atomically**: events fire only after the whole update has been integrated, never between ops.
- `doc.on("update", (bytes, origin) => …)`: for the network and persistence layers.
- `doc.on("change", (ev: ChangeEvent) => …)`. This fires synchronously after commit or remote apply, once per transaction or applied update. The payload:
  - `origin: "local" | "remote" | <user tag>`
  - `changed: Map<ContainerId, Set<key>>`
  - list deltas in `{retain, insert, delete}` form
  - `created` and `deleted` container IDs
- `doc.snapshotVersion: number`: a monotonic counter for `useSyncExternalStore`.
- Reentrancy rule: calling `transact` inside a `change` listener **throws** in dev builds. Listeners queue a follow-up with `queueMicrotask` instead. This needs a test.
- `doc.debugCheckInvariants()` (dev/test only): internal consistency checks used by the property tests (see F10).

### F4 MAJOR: x and y as separate LWW registers produce positions nobody chose

**Problem.** With per-property LWW, x and y are independent registers. Take two users dragging the same shape concurrently. A ends at (100, 100) and B at (500, 500). The x ops and y ops get different Lamport values, so it is possible that B's x wins and A's y wins. The shape lands at **(500, 100), where neither user put it.** Resizing from a corner changes x, y, w and h together and has the same problem. The parent and z of a reparent-and-reorder (F8) should also be one atomic value.

**Proposed change.** The canvas schema in ADR 0001 should group properties by **user intent**, not by field:

- `xy: [x, y]`, or `bounds: [x, y, w, h]`, or a `transform` value
- `parentZ: [parentId, zKey]`

These are still single LWW registers. Independent properties stay separate: `fill`, `stroke`, `opacity`, `text`. A concurrent move and recolor still both survive, which is the original goal. Add a property test: "after merge, every shape's position equals some position one replica wrote".

### F5 MAJOR: drag op volume and coalescing

**Arithmetic.** Pointer events arrive at 60-120 Hz, and higher on 120 Hz displays with `getCoalescedEvents`. One op per event and per property gives:

| Drag | Ops |
|---|---|
| 1 shape, x+y, 120 Hz | 240 ops/s |
| 50-shape multi-select, 120 Hz | 12,000 ops/s |
| That multi-select for 10 s | 120,000 ops |

LWW keeps only the winning value in memory. However, **ADR 0003's block log is append-only and has no compaction until phase 4.** Every one of those ops is persisted, and every new joiner replays it through `SyncResponse`. A demo room with an hour of dragging becomes several megabytes of catch-up data.

**Proposed change.** Add a "Canvas interaction write policy" to ADR 0001, or to a short canvas ADR:

1. **Preview is not state.** During a drag the canvas renders a local transient overlay. Remote users see the live motion through `Awareness` as `{ dragging: ShapeId[], dx, dy }`, throttled to about 30 Hz and interpolated on the receiving side. Awareness is never persisted (ADR 0002).
2. **Commit on pointerup:** one transaction with one `xy` op per moved shape. This also gives exactly one undo step per drag.
3. **Optional crash safety:** a "live commit" every 250-500 ms during long drags. It uses transaction coalescing from F2, so each flush writes at most one op per shape.
4. **Budget test.** A canvas integration test simulates a 2-second drag of 50 shapes and asserts that at most `50 × (1 + flushes)` ops are committed. The same budget is checked in E2E (F21).

### F6 MAJOR: equal fractional keys break `generateKeyBetween`

**Problem.** Two replicas insert into the same gap concurrently and generate the **same key** `k`. Render order `(z, shapeId)` makes that deterministic, which is correct. But a later "insert between these two" calls `generateKeyBetween(k, k)`, and the common implementations throw when `a >= b`. "Bring forward one step" fails the same way.

**Proposed change.**

- Generated keys get a short random suffix (2-3 base-62 characters) taken from an **injected RNG** (F15). That makes collisions practically impossible but still allowed.
- The `between(a, b)` helper takes the neighbour shapes, not raw keys. If the neighbours' keys are equal, it widens to the next distinct key, or generates `between(a, a + suffix(shapeId))`. It never throws.
- Property test: run random concurrent reorder sequences, including forced equal keys, and check that every reorder call succeeds and that the resulting render order puts the moved shape where it was intended among the distinct keys.
- Key growth (an open question): add a bench that records key-length percentiles under a "repeatedly insert at front" workload. Decide on rebalancing with those numbers.

### F7 MAJOR: undo/redo needs hooks now

Undo is a phase-4 feature, but its prerequisites live in the phase-1 API and data model.

- **Origins:** covered by F2. The undo manager only tracks `origin === local` transactions.
- **Prior values:** the core keeps only the winning value per key. So each transaction result must report the **values it overwrote**: `TxnResult.before: Map<ContainerId, Map<key, Value | Absent>>`. The undo stack is local, in memory, and never sent over the wire. Undo is then simply a new transaction that writes the old value with a fresh Lamport.
- **Resurrecting a deleted shape:** ADR 0001 says it "just rewrites the key". With F1 that means `shapes.set(id, <the same container ID>)`. The model must allow an LWW value to point at an **existing** (dead) container rather than a new one. Specify this now.
- **Policy under concurrency** (decide before phase 4): "undo only reverts properties whose current value is still the one I wrote; otherwise skip that property". This follows Figma's principle that undo should not overwrite other people's later changes. It is testable as a property: undo after a remote overwrite leaves the remote value alone.

### F8 MAJOR: groups without a move-tree CRDT

**Problem.** ADR 0001 proposes no groups until a separate ADR. But groups and frames are core canvas UX, and they affect the z-order design: z becomes scoped per parent.

**Proposed change.** Reserve this model now, even if it is not built until later:

- Each shape has `parentZ: [parentId | null, zKey]` as a single LWW register (see F4).
- Concurrent reparenting can create cycles, for example A into B while B goes into A. The **read model** breaks cycles deterministically: for each cycle, ignore the edge whose write has the lowest `(lamport, clientId)`, and attach the orphan to the root.
- This is a pure function of state, so convergence is not affected. Figma uses this approach (parent pointer, fractional index, cycle repair) instead of a move-tree CRDT.
- Add a property test: the rendered tree is always acyclic and identical on every replica.

### F9 MAJOR: clientId per session can still be reused

**Problem.** The rule "generated per session (per tab)" can be broken by accident:

- **Duplicate Tab** in a browser **copies sessionStorage**. A clientId persisted there is then shared by two live writers.
- In phase 4, IndexedDB persistence makes it tempting to resume the old clientId after reopening, which also allows two tabs to share it.

**Proposed change.**

- State in ADR 0001: the clientId is generated **in memory at document load** and is never read from sessionStorage or localStorage.
- Phase 4: resuming a persisted clientId requires holding an exclusive `navigator.locks` lock named after it. If the lock cannot be taken, generate a new one.
- E2E test: duplicate the tab, then check that the two tabs have different clientIds and that the documents still converge.

### F17 MINOR: React subscription pattern

- The Canvas2D (later WebGPU) renderer should **not** reconcile shapes through React. `@converge/canvas` keeps a scene mirror that `change` events update incrementally:
  - a sorted z-index structure keyed by `(z, shapeId)`
  - a dirty set
  - a spatial index for hit testing

  It redraws on `requestAnimationFrame` when the dirty set is not empty.
- React is used only for UI chrome: toolbars, the property panel, the layer list. It uses `useSyncExternalStore` with **per-shape selectors**, backed by immutable per-shape snapshot objects that are replaced only when that shape changes. Combined with `React.memo`, a remote move re-renders one layer-list row, not the whole tree.
- StrictMode runs effects twice in development, so subscriptions must be idempotent. Create the `Doc` outside render, in a module or a provider created once.

### F18 MINOR: presence and awareness

- Cursors are in **world coordinates**, and each viewer projects them through its own camera. Selection is a list of shape IDs. Text carets are **relative positions** (an element ID plus a side), so they stay correct under concurrent edits. Core must export `toRelative(index)` and `fromRelative(pos)` by phase 3.
- Throttle cursor awareness to about 30 Hz with trailing send, and interpolate on the receiver.
- Send an explicit `Awareness(null)` on `pagehide`. A new clientId on every reload otherwise leaves a ghost cursor for the 30-second TTL.
- Validate the awareness payload shape on receipt. It is untrusted input, so use a small hand-written guard, which keeps core free of dependencies.

### F19 MINOR: text in shapes

- Decide the **element unit** before phase 3. Recommendation: UTF-16 code units, because DOM selection APIs use them, but the API **must never split a surrogate pair**:
  - an index inside a pair is rejected
  - a delete is widened to cover the whole pair
  - lone surrogates are rejected at the API boundary (see F3)
- IME composition: commit on `compositionend` instead of per keystroke, so one composed character is one op run rather than many intermediate inserts and deletes.

### F22 MINOR: Vite vs Next.js

I agree with Vite. The canvas is a client-only SPA, so server-side rendering adds nothing, and workers and WebGPU are simpler with plain Vite. Some notes:

- Use **Vitest browser mode** (Playwright provider) for `@converge/canvas` tests that need a real `CanvasRenderingContext2D`, pointer events or `OffscreenCanvas`.
- If phase 5 uses `SharedArrayBuffer` (for example a worker-hosted doc), the dev server and hosting need COOP/COEP headers. Note this in ADR 0004.
- The portfolio landing page can be a static route in the same Vite app. A Next.js site is optional and later.

### F23 MINOR: offline Lamport behaviour

A client that was offline for a long time has low Lamport values. On reconnect, its concurrent edits lose to anything other users wrote meanwhile. That is consistent with "causally latest", but users may find it surprising. Document it in the Consequences section and consider a "your offline changes conflicted" toast in phase 4. That only needs `before` values (F7) compared against what is visible after the merge.

---

## QA lens

### F3 BLOCKER: canonical encoding is underspecified

The phase-1 gate is **byte equality of `encodeState`**, so canonical encoding is part of what the gate means. The following must be specified in SPEC "Payload v1", each with vectors:

| Issue | Proposed rule |
|---|---|
| int vs float64: JS cannot tell `1` from `1.0` | A value is tagged `int` if and only if `Number.isSafeInteger(v)` and `!Object.is(v, -0)`; otherwise it is `float64`. Document that `decode(encode(1.0))` returns `1` and is equal under `Object.is`. |
| `-0`, `NaN`, `±Infinity` | Reject NaN and ±Infinity at the API boundary. They are not JSON-like, and NaN breaks LWW equality. Encode `-0` as float64 `-0` (it must survive a round trip) or normalise it to `0`; pick one and test it. |
| "sorted keys" | Sort by **UTF-8 byte order**. JS's default UTF-16 sort differs for characters above U+FFFF compared with U+E000-U+FFFF, so a later Rust reader would disagree. |
| Lone surrogates | `TextEncoder` silently replaces them with U+FFFD, which breaks round trips. Reject them in keys and string values. |
| Varints | The encoder emits the minimal LEB128 form, and decoders **reject** overlong forms. Otherwise there is more than one valid encoding and byte equality says nothing. |
| What `encodeState` covers | Spell it out: integrated ops, tombstones, dead containers (F1), and **not** the pending buffer or local-only metadata such as wall-clock `ts`. If `ts` is part of the state, then two replicas that apply the same ops still match only if `ts` comes from the op and not from the receiver. |

### F10 MAJOR: incomplete invariants, plus a contradiction

ADR 0001 says convergence holds for "any permutation **(respecting causality)**". ADR 0004's generator uses "random delivery order with duplication", which breaks causality, and it must, because otherwise causal buffering is never tested. Make the convergence statement hold for **any delivery order with duplicates, after quiescence**.

Invariants to add to ADR 0001, each mapped to a test:

1. **Quiescence:** once every message has been delivered and anti-entropy has finished, the pending buffer is empty on every replica (F1).
2. **SV agreement first:** check state-vector equality before byte equality. That separates "the harness did not deliver everything" from "the CRDT diverged".
3. **Visible-view equality:** `toJSON()` of the visible document is equal on every replica, and is also equal to a value recomputed from a fresh decode.
4. **Load equivalence:** `load(encodeState(A))` followed by ops X gives the same bytes as A followed by ops X. This exercises the snapshot and catch-up path.
5. **Update split/merge equivalence:** applying an update as one block, split at arbitrary counter boundaries, or with prefixes the replica already has, gives the same result. ADR 0002 §3 depends on partial overlap working.
6. **Counter contiguity:** for each client, the integrated counters form `[0, sv[c])` with no gaps. `debugCheckInvariants()` checks this.
7. **Sequential model equivalence:** a single replica (no concurrency) behaves exactly like a plain JS `Map` or `Array` model. Test it with fast-check `fc.commands` model-based testing.
8. **Local intent for maps:** a local `set` is visible immediately, and wins over every op the replica has already seen.
9. **Decoder totality:** for arbitrary bytes, `decodeUpdate` returns either `Ok` or a typed `Err`. It never throws and never allocates more than the input size allows. A length prefix larger than the remaining bytes is an error, not an allocation.
10. **Intent-grouped registers** (F4) and **acyclic render tree** (F8), once those are adopted.
11. **Internal consistency after every step** (not only at the end): `debugCheckInvariants()` checks tree links, that origins exist, that index caches match a recount, and that the LWW winner is the maximum of the retained metadata.

### F11 MAJOR: a testable form of non-interleaving

"Two concurrent runs are not interleaved" needs an executable definition:

- **Generator:** take a quiescent prefix. Then replicas R1..Rk each independently type a run at the **same** visible position without seeing each other's runs. Each run is either forward typing (repeated `insert(i++)`) or backward typing (repeated `insert(i)`). Then merge.
- **Check:** in the merged visible list, each run's elements form a contiguous block, in typing order. The FugueMax paper's guarantee covers both forward and backward runs. Assert exactly what the paper proves, nothing more: interleaving can still be legitimate when runs start at different origins.
- Add the paper's worked examples as fixed regression cases.

### F12 MAJOR: choice of oracle

- ADR 0001 and ADR 0004 plan a "differential test against a naive tree-based **Fugue**". According to the paper, Fugue "falls slightly short of achieving maximal non-interleaving", while FugueMax is proven to achieve it. The two can therefore order elements differently in some concurrent cases ([paper](https://ar5iv.labs.arxiv.org/html/2305.00583)). Used as an order oracle, naive Fugue either fails spuriously, or someone "fixes" the FugueMax implementation until it matches Fugue.
- **Proposed change:** the order oracle must be a naive **FugueMax**. That can be the paper's own reference implementation, or a deliberately slow tree implementation written from the paper's pseudocode. That slow implementation is cross-checked against the paper's examples, so the same author does not test their own misreading. Compare exact visible order and the tombstone set.
- **Yjs as an oracle:** useful, but only for part of the behaviour.
  - Not for concurrent ordering: YATA orders differently.
  - Not for map conflicts: Yjs resolves concurrent map writes by its own item ordering and clientId, not Lamport.
  - Valid for:
    - (a) **sequential histories**: same visible result
    - (b) the **visible multiset** of list elements after any concurrent history, because which elements survive does not depend on the algorithm
    - (c) phase-5 size and speed baselines
  - Keep Yjs as a dev dependency of `testkit` only.

### F13 MAJOR: seeds, reproducibility and shrinking

**Problem.** A fast-check seed plus path reproduces a failure only while the arbitraries stay byte-for-byte the same. Any change to the generator silently changes what a "fixed seed list" means, and turns old failing seeds into passing ones.

**Proposed design** (`@converge/testkit`):

- **The scenario is the reproducer.** A scenario is pure JSON:
  ```ts
  type Scenario = { v: 1; replicas: number; steps: Step[] };
  type Step =
    | { t: "local"; r: number; op: OpSpec }               // op uses RELATIVE refs
    | { t: "deliver"; from: number; to: number; pick: number } // pick = index into that queue
    | { t: "dup"; from: number; to: number; pick: number }
    | { t: "drop"; from: number; to: number; pick: number }    // recovered later by anti-entropy
    | { t: "partition"; groups: number[][] } | { t: "heal" }
    | { t: "sync"; a: number; b: number }                  // SV-based anti-entropy
    | { t: "reload"; r: number };                          // r := load(encodeState(r))
  ```
- **Relative references keep shrinking valid.** Positions and targets are fractions or indices taken modulo whatever is currently live, such as `{ kind: "insert", at: 0.37, text: "ab" }` or `{ kind: "set", shape: 2, key: 1 }`. Removing earlier steps then never makes later steps invalid, so fast-check's built-in array shrinking produces small counterexamples without custom shrinkers.
- **Network model:** a queue of updates per ordered pair of replicas.
  - `deliver` pops any element (reordering).
  - `dup` delivers without popping.
  - `drop` discards.
  - Partitions block `deliver` across groups.
  - The run ends with a deterministic **quiescence phase**: heal, then all-pairs SV sync until the state vectors stop changing. Then assert F10 (1-5) and the oracle checks (F12).
- **Regression corpus:**
  - Every minimised failure is written to `packages/testkit/corpus/*.json` and committed together with the fix.
  - `pnpm test:corpus` replays every file on every PR, independent of seeds.
  - CI uploads failing scenarios as artifacts and prints a one-line replay command: `pnpm testkit replay <file>`.
- **Seed list:** keep the fixed seeds for determinism of the 10k gate. Record the generator version in the output, and accept that changing the generator re-baselines the gate. The corpus is what preserves past bugs.

### F14 MAJOR: proving the gate can detect bugs

**Problem.** Uniform random ops over large spaces almost never produce the cases that matter: concurrent writes to the same key, concurrent inserts at the same gap, deleting an element another replica is inserting next to, ops on a container that is losing an LWW race, or concurrent root creation. 10,000 passing scenarios could all be easy ones.

**Proposed changes.**

- **Small-scope bias:**
  - 1-3 shapes and 1-3 property keys per scenario
  - lists of length 0-8 most of the time
  - 2-3 replicas in about 80% of scenarios
  - weighted op mix: a hot-spot position (same gap) in about 30% of inserts
- **Coverage labels:** use `fc.statistics` or counters for each interesting event, such as `concurrentSameKey`, `concurrentSameGap`, `opOnDeadContainer`, `outOfCausalOrder`, `duplicateDelivery`, `equalZKeys` and `reloadMidScenario`. The gate **fails** if any label falls below a minimum hit rate, for example 5%.
- **Mutation check:**
  - Add a dev-only `CONVERGE_MUTANT=<id>` switch with about 8 deliberate bugs: flipped tiebreak, Lamport not bumped on receive, skipped buffering, dropped duplicate check, wrong origin side, `encodeState` without sorting, dead container discarded, off-by-one in a run split.
  - A CI job runs a 1k-scenario gate against each mutant and **must fail on every one**.
  - This is cheaper than Stryker, and it is a strong README point.

### F15 MAJOR: deterministic core

- Core receives `clientId`, the RNG (for fractional-key suffixes, F6) and the clock (for optional `ts`) via `new Doc({ clientId, rng, now })`. Defaults: `crypto.getRandomValues` and `Date.now`.
- Add a lint or grep check in CI: no `Math.random`, `Date.now`, `crypto` or `performance` inside `packages/core/src` except in the defaults module.
- The harness derives every replica's clientId and RNG from the scenario seed. Include deliberate **clientId orderings**, for example replica 0 having the largest ID, because tiebreak bugs often show up only for one ordering.

### F16 MAJOR: conformance vector format

ADR 0002 uses `{ name, description, hex, decoded }`, which has these gaps:

- **No negative vectors.** Add `kind: "valid" | "invalid"` and `error: "<TypedErrorCode>"`. Required invalid cases:
  - truncated frame
  - overlong LEB128
  - varint longer than 10 bytes
  - value above 2^53-1 where TS needs a safe number
  - unknown version or message type
  - invalid UTF-8
  - length prefix larger than the remaining bytes
  - `len = 0` block
  - counter overflow
  - trailing garbage
- **u64 in JSON.** `clientId` is 53-bit, but `seq` and Rust's u64 counters are wider, and `JSON.parse` loses precision above 2^53. All integer fields in `decoded` should be **decimal strings**, bytes should be hex strings, and floats should be their hex bit pattern so that `-0` and specific NaN payloads can be expressed.
- **Canonical check.** For every valid vector, `encode(decode(hex)) === hex`, in both languages.
- **Generated, then frozen.** A TS script generates edge-case vectors (boundary varints 0/127/128/16383/16384/2^53-1, empty and maximum sizes, every message type) plus about 50 random property-generated frames. The output is committed, and from then on it is append-only.
- **Golden state vectors** for "Payload v1": a fixed op script mapped to the expected `encodeState` hex. These catch accidental format changes that the convergence gate cannot see, because every replica would change in the same way.
- **Cross-language differential fuzz (nightly):** TS generates random valid frames, a small Rust CLI decodes and re-encodes them from stdin, and the bytes are compared. Random invalid bytes must give the same error class in both languages.

### F20 MINOR: CI time budget

- **Cost model:** about 10k scenarios × about 40 steps on average × about 2.8 replicas, plus a quiescence phase and oracles. That is roughly 1-3M op integrations, plus around 30k `encodeState` and oracle runs. Expect about 1-4 minutes single-threaded on a GitHub-hosted runner, before any optimisation.
- **Size distribution:** about 90% small (≤ 40 steps), 9% medium (≤ 200), 1% large (≤ 1,000). Small cases find most bugs; large ones catch performance cliffs and run splitting.
- **Sharding:** split the fixed seed list into 4 shards and run them as a matrix job or with Vitest `--shard`. Target **under 3 minutes wall-clock** for the `convergence` job. Run `debugCheckInvariants()` after every step only in small scenarios, and only at the end in large ones.
- **Nightly 1M:** a matrix of 8-16 shards with random base seeds. Each shard stays well under the 6-hour job limit. Failures go to the corpus artifact (F13). Optionally, automatically open an issue that contains the replay command.
- **Caching:** Turbo may cache the deterministic PR gate, but the cache key must include the testkit sources and the seed list. The nightly job uses `--force`.
- **Timing guard:** print scenarios per second for each run. A drop of more than 2x is a warning that points to a performance regression in core.

### F21 MINOR: E2E multi-client tests (phase 2-3, Playwright)

- Use one Playwright test with **N browser contexts**: separate storage and separate clientIds. Run them against the real Rust server and Postgres from `docker compose`.
- Test-only hook: `window.__converge = { stateHash(), sv(), opCount(), applyScript(ops) }`. It is compiled in only when `import.meta.env.MODE === "test"`. **Assert convergence by state hash, not by pixels.**
- **Chaos:**
  - `context.setOffline(true/false)` for partitions
  - `page.routeWebSocket` to delay, drop or duplicate frames
  - server restart through docker in the middle of a test, which also covers the ADR 0003 "ack implies durable" test from the client side
- **Scenarios:**
  - two users drag the same shape (end state is consistent; F4 property)
  - 50-shape multi-select drag (op budget from F5)
  - edit offline, then reconnect
  - duplicated tab (F9)
  - remote cursor appears and disappears on `pagehide` (F18)
- **Visual tests:** a few screenshot tests in headless Chromium with fixed DPR and viewport and a pixel tolerance. Visual tests do not gate convergence.
- **Frame timing:** record a trace for a scripted drag and publish p95 frame time as a nightly trend. Do not gate PRs on it, because shared runners are too noisy.

---

## Suggested ADR edits, by owner (for the Architect)

- **ADR 0001:**
  - add "Containers" (F1), "API surface" (F2) and "Canonical values" (F3)
  - group the canvas schema by intent (F4)
  - add the write policy (F5) and fractional-key rules (F6)
  - add undo hooks (F7) and the groups model (F8)
  - add clientId storage rules (F9)
  - expand the invariants (F10, F11)
  - change the oracle to naive FugueMax (F12)
- **ADR 0004:**
  - add testkit design and corpus (F13), coverage labels and mutants (F14)
  - add the determinism lint (F15), sharding and budget (F20)
  - add Vitest browser mode and E2E (F21, F22)
- **ADR 0002:** vector format (F16). Note under the Awareness section the drag preview and explicit leave (F5, F18).
