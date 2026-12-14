# ADR 0005: Core API, transactions, change events and determinism rules

- Status: Accepted (2026-12-14)
- Review history: Created 2026-12-14 in response to review findings F2, F5, F7, F15, F17, M1
  (`reviews/resolution.md`).
- Phase: 1. Depends on ADR 0001.

## Context

The algorithms in ADR 0001 cannot be used without an API for mutating and observing the document.
The canvas, atomic multi-select moves, drag coalescing, undo (phase 4) and React subscriptions all
depend on its shape. The API is also where determinism is won or lost: the 10k gate and the
regression corpus (ADR 0006) need bit-for-bit reproducible runs.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| **Explicit transactions; counters and Lamport assigned at commit** | Coalescing before IDs exist; atomic remote apply; one transaction = one block | Slightly more API |
| Every `set` is an immediate op (auto-commit) | Simplest | Floods the log during drags; remote peers can see half of a multi-select move |
| Fine-grained per-container observers only (Yjs-style deep observers) | Familiar | Harder to keep atomic, and harder to diff for a renderer |

## Decision

1. **Construction and dependency injection.**
   `new Doc({ clientId?, rng?, now? })`:
   - `rng: () => number` in `[0, 1)`, used for the clientId and fractional-key suffixes.
   - `now: () => number`, in milliseconds, used only for the Lamport lower bound (ADR 0001 §2).
   - Defaults live in `src/defaults.ts`, the only file allowed to touch `crypto.getRandomValues` or
     `Date.now`. The testkit always injects all three, derived from the scenario.
2. **Handles.**
   - Roots: `doc.getMap(name)` and `doc.getList(name)`. Roots are implicit (ADR 0001 §5), and the
     kind is part of the ID.
   - `MapHandle`: `get`, `set(key, value)`, `delete(key)`, `createMap(): ContainerId` (whose key is
     its own ID), `setRef(key, containerId)` (an existing container only), `keys()`, `toJSON()`.
   - `ListHandle`: `insert(index, ...values)`, `delete(index, count)`, `get`, `length`, `toArray()`.
   - Invalid values throw `ConvergeValueError` at the call site (ADR 0001 §7).
3. **Transactions.** `doc.transact(fn, { origin? }): TxnResult`.
   - Mutations outside `transact` are wrapped automatically, one transaction per call.
   - Inside a transaction, repeated writes to the same `(container, key)` **collapse to the last
     one**. Insert-then-delete of the same element inside one transaction cancels out.
   - On commit, ops get contiguous counters and Lamport values, and form exactly one block.
   - `TxnResult = { opCount, update: Uint8Array, before: Map<ContainerId, Map<key, Value | Absent>> }`.
     `before` holds the values the transaction overwrote. The phase-4 undo manager builds an inverse
     transaction from it. The undo stack is local and never sent.
   - An empty transaction produces no block and no events.
4. **Remote application.**
   `doc.applyUpdate(bytes, origin?) → { integrated: number, buffered: number }`.
   - The whole update is integrated before any event fires.
   - Ops with unmet dependencies are buffered (ADR 0001 §6).
   - Malformed bytes return a typed error and leave the document unchanged.
5. **Events** fire synchronously after a local commit or a remote apply, once per transaction or update:
   - `doc.on("update", (bytes, origin))`: for the network and persistence layers.
   - `doc.on("change", (ev))`:
     - `ev = { origin, local: boolean, changed: Map<ContainerId, Set<key>>, listDeltas: Map<ContainerId, Delta[]>, created: ContainerId[], died: ContainerId[] }`
     - `Delta` = `{retain} | {insert: Value[]} | {delete: n}`, in visible-index space.
   - `doc.version`: a monotonic number for `useSyncExternalStore`.
   - **Reentrancy:** calling `transact` or `applyUpdate` inside a listener throws
     `ConvergeReentrancyError`. Listeners schedule follow-up work with `queueMicrotask`.
6. **Sync helpers:** `doc.stateVector()`, `doc.encodeUpdateFrom(sv)` (aligned blocks, ADR 0002 §2),
   `doc.encodeState()`, `Doc.load(bytes, deps)`.
7. **Test-only:** `doc.debugCheckInvariants()` checks internal consistency:
   - tree links
   - that origins exist
   - counter contiguity
   - that index caches match a recount
   - that each LWW winner is the max of the retained metadata
   - that buffer caps hold

   It is tree-shaken from production builds.
8. **Determinism rules for `packages/core`** (CI grep plus review checklist):
   - No `Math.random`, `Date.now`, `new Date`, `performance` or `crypto` outside `defaults.ts`.
   - Never iterate a JS `Map`/`Set` to produce encoded output or ordering decisions without sorting.
     Insertion order depends on arrival order.
   - No floating-point arithmetic in ordering decisions. Fractional keys are strings.
   - No `WeakRef`, `FinalizationRegistry` or timers.
9. **Interaction write policy** (binding guidance for `@converge/canvas`, phase 3):
   - **The drag preview is not document state.** It is rendered as a local overlay. Remote users
     see it through `Awareness` (`{dragging: ShapeId[], dx, dy}`, at most 30 Hz, interpolated).
   - On `pointerup`, one transaction writes one `xy` per moved shape. That is exactly one undo step.
   - During long drags, an optional flush every 250-500 ms. Thanks to coalescing, each flush writes
     at most one op per shape.
   - Op budget test: a 2-second drag of 50 shapes commits ≤ `50 × (1 + flushes)` ops.
   - The renderer keeps a scene mirror updated from `change` events (z-sorted index, dirty set,
     spatial index) and redraws on `requestAnimationFrame`. React is used only for chrome, with
     per-shape selectors via `useSyncExternalStore`. The `Doc` is created outside React render
     (StrictMode-safe).

## Consequences

- Positive: drag volume, multi-select atomicity and undo prerequisites are solved in the core, once.
- Positive: injected RNG and clock make every scenario replayable from its JSON alone.
- Negative: an origin model and reentrancy rules to document. Misuse throws early in dev and tests.
- Negative: `before` maps cost memory for large transactions. They are only kept while the caller
  holds the `TxnResult`.

## Open questions

- Should `change` events carry the previous values for remote changes too (useful for the
  "overwritten" toast)? Defer to phase 4.
- Relative positions (`toRelative(index)` and `fromRelative(pos)`) for text carets in awareness are
  required by phase 3. The API shape is not decided yet.
