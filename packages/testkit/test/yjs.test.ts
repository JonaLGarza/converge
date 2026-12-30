import { asClientId, Doc } from "@converge/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

/**
 * Yjs as a partial oracle (ADR 0006 §5): same visible list after a sequential history, and the same
 * *multiset* after a concurrent one. Its concurrent order (YATA) is different by design.
 */
const step = fc.record({
  r: fc.nat({ max: 2 }),
  kind: fc.constantFrom("insert" as const, "insert" as const, "remove" as const, "sync" as const),
  at: fc.nat({ max: 1000 }),
  from: fc.nat({ max: 2 }),
});

class Pair {
  readonly ours: Doc;
  readonly theirs: Y.Doc = new Y.Doc();

  constructor(client: number) {
    this.ours = new Doc({ clientId: asClientId(client), rng: () => 0, now: () => 0 });
    this.theirs.clientID = client;
  }

  get values(): unknown[] {
    return this.ours.getList("l").toArray();
  }

  get yValues(): unknown[] {
    return this.theirs.getArray("l").toArray();
  }

  insert(at: number, value: string): void {
    this.ours.getList("l").insert(at % (this.values.length + 1), value);
    this.theirs.getArray("l").insert(at % (this.yValues.length + 1), [value]);
  }

  /** Removes the same element from both, found by value because the orders may differ. */
  remove(at: number): void {
    const value = this.values[at % (this.values.length || 1)];
    if (value === undefined) return;
    this.ours.getList("l").delete(this.values.indexOf(value), 1);
    this.theirs.getArray("l").delete(this.yValues.indexOf(value), 1);
  }

  pull(from: Pair): void {
    this.ours.applyUpdate(from.ours.encodeUpdateFrom(this.ours.stateVector()));
    Y.applyUpdate(this.theirs, Y.encodeStateAsUpdate(from.theirs, Y.encodeStateVector(this.theirs)));
  }
}

function run(
  steps: readonly { r: number; kind: string; at: number; from: number }[],
  sequential: boolean,
): Pair[] {
  const pairs = [1, 2, 3].map((client) => new Pair(client));
  steps.forEach(({ r, kind, at, from }, i) => {
    const pair = pairs[r] as Pair;
    if (sequential) for (const other of pairs) pair.pull(other);
    if (kind === "insert") pair.insert(at, `v${i}`);
    else if (kind === "remove") pair.remove(at);
    else pair.pull(pairs[from] as Pair);
    if (sequential) expect(pair.values).toEqual(pair.yValues);
  });
  for (let round = 0; round < 2; round++)
    for (const a of pairs) for (const b of pairs) if (a !== b) a.pull(b);
  return pairs;
}

describe("Yjs as a partial oracle", () => {
  const steps = fc.array(step, { maxLength: 40, size: "max" });

  it("agrees on sequential histories", () => {
    fc.assert(
      fc.property(steps, (s) => {
        for (const pair of run(s, true)) expect(pair.values).toEqual(pair.yValues);
      }),
    );
  });

  it("agrees on which elements survive a concurrent history", () => {
    fc.assert(
      fc.property(steps, (s) => {
        for (const pair of run(s, false)) expect([...pair.values].sort()).toEqual([...pair.yValues].sort());
      }),
    );
  });
});
