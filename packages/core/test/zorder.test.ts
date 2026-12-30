import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { asClientId, between, ConvergeValueError, compareOpId, compareZ, type ZShape } from "../src/index.ts";

const shape = (z: string, client = 1, counter = 0): ZShape => ({
  id: { client: asClientId(client), counter },
  z,
});

/** Small deterministic generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** `moved` renders strictly between its neighbours. */
function expectBetween(prev: ZShape | null, moved: ZShape, next: ZShape | null): void {
  if (prev !== null) expect(compareZ(prev, moved)).toBe(-1);
  if (next !== null) expect(compareZ(moved, next)).toBe(-1);
}

const client = fc.oneof(
  fc.integer({ min: 1, max: 70 }),
  fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
);
const counter = fc.oneof(fc.nat(70), fc.nat({ max: Number.MAX_SAFE_INTEGER }));
const idArb = fc.record({ client: client.map(asClientId), counter });
/** Few characters, the extremes among them, so that equal keys, prefixes and full digits are common. */
const zArb = fc.oneof(
  fc.string({ unit: fc.constantFrom("-", "0", "1", "V", "y", "z"), maxLength: 7 }),
  fc.string({ unit: "binary", maxLength: 3 }),
);
const shapeArb: fc.Arbitrary<ZShape> = fc.record({ id: idArb, z: zArb });
/** Includes both ends of the generator's range, where a missing jitter guarantee would show. */
const rngArb = fc.oneof(
  fc.constant(() => 0),
  fc.constant(() => 1 - 2 ** -53),
  fc.integer().map(seeded),
);
const RUNS = { numRuns: 5000 };

describe("z-order (ADR 0008)", () => {
  it("orders by (zKey, shapeId) when no key was made to split a tie", () => {
    const plain = fc.string({ unit: fc.constantFrom("0", "V", "z"), maxLength: 4 });
    fc.assert(
      fc.property(idArb, plain, idArb, plain, (idA, a, idB, b) => {
        const expected = a === b ? compareOpId(idA, idB) : a < b ? -1 : 1;
        expect(compareZ({ id: idA, z: a }, { id: idB, z: b })).toBe(expected);
      }),
      RUNS,
    );
  });

  it("puts a shape between any two others, whatever their keys and its own ID", () => {
    fc.assert(
      fc.property(shapeArb, shapeArb, idArb, rngArb, (a, b, id, rng) => {
        fc.pre(compareZ(a, b) !== 0);
        const [prev, next] = compareZ(a, b) < 0 ? [a, b] : [b, a];
        for (const [p, n] of [
          [prev, next],
          [null, next],
          [prev, null],
          [null, null],
        ] as const) {
          const z = between(p, n, rng);
          expect(z).toMatch(/^[-0-9A-Za-z]+$/);
          expectBetween(p, { id, z }, n);
        }
      }),
      RUNS,
    );
  });

  it("puts a shape between two with equal keys, again and again", () => {
    const rng = seeded(1);
    const [prev, first] = [shape("V", 1), shape("V", 2)];
    let next = first;
    for (let i = 0; i < 50; i++) {
      const moved = shape(between(prev, next, rng), 3, i);
      expectBetween(prev, moved, next);
      next = moved;
    }
  });

  it("goes above `prev` when the neighbours are not in order", () => {
    fc.assert(
      fc.property(shapeArb, shapeArb, idArb, rngArb, (a, b, id, rng) => {
        const [low, high] = compareZ(a, b) <= 0 ? [a, b] : [b, a];
        expectBetween(high, { id, z: between(high, low, rng) }, null);
        expectBetween(low, { id, z: between(low, low, rng) }, null);
      }),
      RUNS,
    );
  });

  it("gives concurrent inserts into one gap different keys, and depends only on the rng", () => {
    const [prev, next] = [shape("V", 1), shape("W", 2)];
    expect(between(prev, next, seeded(1))).not.toBe(between(prev, next, seeded(2)));
    expect(between(prev, next, seeded(1))).toBe(between(prev, next, seeded(1)));
    expect(() => between(prev, next, () => 1)).toThrow(ConvergeValueError);
  });

  it("keeps a list that is reordered at random in the intended order", () => {
    const move = fc.record({ from: fc.nat(), to: fc.nat(), tie: fc.nat(4) });
    fc.assert(
      fc.property(fc.array(move, { maxLength: 60, size: "max" }), fc.integer(), (moves, seed) => {
        const rng = seeded(seed);
        let order = Array.from({ length: 8 }, (_, i) => shape("V", i + 1));
        for (const { from, to, tie } of moves) {
          const [moved] = order.splice(from % order.length, 1) as [ZShape];
          const at = to % (order.length + 1);
          const [prev, next] = [order[at - 1] ?? null, order[at] ?? null];
          // Now and then a neighbour's key is copied, as two replicas with the same jitter would.
          const z = tie === 0 && prev !== null ? prev.z : between(prev, next, rng);
          order.splice(at, 0, { ...moved, z });
          if (tie === 0) order = order.sort(compareZ);
          expect([...order].sort(compareZ)).toEqual(order);
        }
      }),
    );
  });
});

describe("z-key length (ADR 0006 §4.13)", () => {
  /** Key lengths of `moves` keys, each made by `step` from the previous shape. */
  function measure(name: string, moves: number, step: (last: ZShape, rng: () => number) => string): number {
    const rng = seeded(7);
    const lengths: number[] = [];
    let last = shape("V000");
    for (let i = 0; i < moves; i++) {
      last = shape(step(last, rng), 3, i);
      lengths.push(last.z.length);
    }
    lengths.sort((a, b) => a - b);
    const at = (p: number): number => lengths[Math.min(moves - 1, Math.floor(p * moves))] ?? 0;
    console.log(`${name}: p50 ${at(0.5)}, p95 ${at(0.95)}, p99 ${at(0.99)}, max ${at(1)}`);
    return at(1);
  }

  it("does not grow when shapes go to the front or the back", () => {
    expect(measure("10,000 to the front", 10_000, (last, rng) => between(last, null, rng))).toBe(7);
    expect(measure("10,000 to the back", 10_000, (last, rng) => between(null, last, rng))).toBe(7);
  });

  it("stays short for random moves among 100 shapes", () => {
    const order: ZShape[] = [];
    const longest = measure("10,000 random moves", 10_000, (last, rng) => {
      const at = Math.floor(rng() * (order.length + 1));
      const z = between(order[at - 1] ?? null, order[at] ?? null, rng);
      order.splice(at, 0, { ...last, z });
      if (order.length > 100) order.splice(Math.floor(rng() * order.length), 1);
      return z;
    });
    expect(longest).toBeLessThan(40);
  });

  it("grows by about one character per 5 moves in the worst case, a single gap", () => {
    const ceiling = shape("W", 2);
    const longest = measure("1,000 into one gap", 1000, (last, rng) => between(last, ceiling, rng));
    expect(longest).toBeLessThan(300);
  });
});
