# ADR 0008: Z-order keys

- Status: Proposed (2026-12-30)
- Phase: 1. Amends ADR 0001 §10. Everything else in it stands.

## Context

ADR 0001 §10 orders shapes by `(zKey, shapeId)` and asks for a `between(prevShape, nextShape)` that
never throws and "widens" when both neighbours have the same key. With that order, widening cannot
put the shape where the user dropped it. If A and B both have the key `k`, a third key is either
smaller than `k` (below both), greater (above both), or `k` itself, and then its fixed shape ID
decides. No key means "between A and B".

## Options considered

| Option | Pros | Cons |
|---|---|---|
| Place the shape above both | Simplest | The shape does not land where it was dropped |
| Give B a new key as well | Keeps the order as it is | A move writes to a shape the user did not touch, and can undo a concurrent move of it |
| **Let a key refer to a place after a tied shape** | Exact place, one write | Keys of split ties are longer |

## Decision

1. **Render order.** Shapes are ordered by the string `zKey + "-" + id`, compared character by character.
   - Keys use `0-9A-Za-z` and `-`, which sorts below all of them.
   - `id` is the client and the counter, each in base 62 after its number of digits, so that string
     order equals numeric order.
   - For keys without `-` this **is** the order `(zKey, shapeId)`. The two differ only for keys that
     split a tie: these start with the whole string of the lower shape, so they sort right after it.
   - `compareZ(a, b)` is the only definition of this order. Nothing else may compare z-keys.
2. **`between(prev, next, rng)`** returns a key for one shape that renders strictly between the two.
   - `null` means no neighbour on that side.
   - It never throws because of its neighbours. If they are not in order, `next` is ignored and the
     shape goes right above `prev`. An `rng` outside `[0, 1)` does throw, as in ADR 0005.
   - 3 random characters end every key, so concurrent inserts into one gap rarely get equal keys.
3. **Front and back count, they do not halve.** With only one neighbour, the first 4 characters go up
   or down by one. That allows about 7 million moves in each direction before a key gets longer.
4. **Malformed keys.** A key from a peer that is not a string of the alphabet counts as `""`, the
   bottom. Every replica does the same, so the order stays identical.
5. **No rebalancing in phase 1**, as ADR 0001 says. Measured key lengths, jitter included:

   | Workload | p50 | p95 | p99 | Max |
   |---|---|---|---|---|
   | 10,000 to the front | 7 | 7 | 7 | 7 |
   | 10,000 to the back | 7 | 7 | 7 | 7 |
   | 10,000 random moves | 11 | 16 | 17 | 21 |
   | 1,000 into one gap | 106 | 197 | 204 | 205 |

## Consequences

- Positive: "between these two" is always possible and costs one LWW write.
- Positive: the common moves, to the front and to the back, keep keys at 7 characters.
- Negative: anyone who sorts by z-key must use `compareZ`, not `(zKey, shapeId)`.
- Negative: repeated moves into one gap add about one character every 5 moves. Rebalancing stays an
  open question for phase 3, with real canvas use.
- The `equalZKeys` coverage label and the gate part of ADR 0006 §4.13 belong to the testkit and come in
  a separate change.
