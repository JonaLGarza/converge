# ADR 0007: Core details settled while implementing phase 1

- Status: Proposed (2026-12-30)
- Phase: 1. Amends ADR 0001 §8, ADR 0002 §2 and ADR 0005 §2-§6. Everything else in them stands.

## Context

ADRs 0001, 0002 and 0005 fix the algorithms and the API, but leave some questions open that the
core has to answer: how to reach a nested map, what a replica sends for an op whose effect was
superseded, and how a caller learns that the pending buffer overflowed.

## Decision

1. **Nested map handles.** `doc.getMap(name | ContainerId)`. An unknown ID, or a list ID, throws
   `ConvergeValueError`. A map created by `createMap()` is stored under `containerKey(id)`. Phase 1 has
   no nested lists.
2. **References** may only point to maps created by an op. Root containers cannot be referenced.
   References can form cycles, so `toJSON()` renders a map that is already on the current path as `null`.
3. **One element, one op.** Each inserted element and each deleted element is its own op.
4. **Superseded ops become `skip`.** The canonical state does not keep overwritten values
   (ADR 0001 §8), so it cannot resend them. Every op still occupies its counter:

   | Op | What is kept and resent |
   |---|---|
   | Map write that lost | `skip` |
   | Insert of a deleted element | the insert without its value |
   | Delete of an already deleted element | `skip`, except the delete with the lowest OpId |
   | `createMap` | always kept, because dead containers are kept |
   | Op that has no valid target | `skip` |

   This is safe because a replica only skips an op when it holds the op that supersedes it, and
   `encodeUpdateFrom(sv)` sends that one too whenever the peer lacks it. A live replica and a
   reloaded one follow the same rule, so they produce the same bytes.
5. **`encodeState()` is a header (`"CV"`, version 1) plus the update from the empty state vector.**
   One codec serves both. Clients are sorted, and blocks are the maximal runs in which counter and
   Lamport both grow by one, so the bytes do not depend on how updates were split or merged.
   `encodeUpdateFrom` uses the same runs, so a catch-up block may cover several adjacent transactions.
   The update of a local commit is still exactly one block.
6. **Buffering is per op.** If a block has an unmet dependency, the ops before it are integrated and the
   rest wait. Holding whole blocks could deadlock once blocks have been split and merged.
   `applyUpdate` still fires its events only after everything it can integrate is in.
7. **Results.** `ApplyResult.integrated` counts the ops integrated by the call, buffered ones
   included. `buffered` is the number of ops waiting afterwards. `overflowed: true` means that the
   buffer passed its cap and was cleared, and that the caller must resync from `stateVector()`. The caps
   default to 100,000 ops and 16 MiB and can be set with `DocOptions.pendingLimits`.
8. **Malformed bytes throw `ConvergeDecodeError`** and leave the document unchanged.
9. **Transactions.**
   - Nothing touches the document until commit, so a transaction that throws is discarded whole.
   - Ops are ordered: map creations, map writes, then list inserts and deletes. Creations come first so
     that `createMap()` can return its final ID before later writes coalesce.
   - Deleting a key that has no value is not an op.
   - Calling `transact` or `applyUpdate` inside `transact` throws `ConvergeReentrancyError`.
10. **Events.**
    - For a remote apply, `update` carries exactly the ops that were integrated by that call.
    - `created` lists maps that became reachable from a root, resurrected ones included. `died` lists
      maps that stopped being reachable.
    - No op integrated means no event.
11. **`Doc.load` redraws the clientId** if the RNG returns one that already has ops in the state.

## Consequences

- Positive: one codec, and catch-up bytes that shrink as writes are superseded.
- Negative: a replica that receives a `skip` before the op that supersedes it shows the older state for
  that key until the second one arrives. Replicas still converge once both are in.
- Negative: index lookups and list transactions are O(list length), and a change in map references
  recomputes reachability over all maps. Phase 5 measures and improves both.
