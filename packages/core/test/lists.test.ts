import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeUpdate } from "../src/codec.ts";
import { ConvergeValueError, type Doc } from "../src/index.ts";
import { makeDoc, sync } from "./helpers.ts";

const text = (doc: Doc): string => doc.getList("t").toArray().join("");

/**
 * Independent oracle: rebuilds the whole order from the ops with recursion and full sorts, straight
 * from the paper's definition. It shares the wire format with the core, but no list code.
 */
function naiveOrder(doc: Doc): string {
  interface Item {
    id: string;
    client: number;
    counter: number;
    parent: string;
    side: string;
    right: string | null;
    value: unknown;
  }
  const items: Item[] = [];
  for (const block of decodeUpdate(doc.encodeUpdateFrom(new Map()))) {
    block.ops.forEach((op, i) => {
      if (op.t !== "insert") return;
      const { at } = op;
      const name = (o: { client: number; counter: number }): string => `${o.client}:${o.counter}`;
      const id = { client: block.client, counter: block.start + i };
      items.push({
        id: name(id),
        ...id,
        parent: at.parent === null ? "start" : name(at.parent),
        side: at.side,
        right: at.side === "R" && at.right !== null ? name(at.right) : null,
        value: op.value,
      });
    });
  }
  const byId = (a: Item, b: Item): number => a.client - b.client || a.counter - b.counter;
  // Insert items one at a time in causal order, recomputing the full traversal before each step.
  const placed: Item[] = [];
  const walk = (at: string): string[] => {
    const kids = (side: string): Item[] => placed.filter((p) => p.parent === at && p.side === side);
    const right = kids("R");
    const order = new Map(rights.map((id, i) => [id, i]));
    const position = (p: Item): number =>
      p.right === null ? Number.POSITIVE_INFINITY : (order.get(p.right) ?? -1);
    right.sort((a, b) => (position(a) === position(b) ? byId(a, b) : position(b) - position(a)));
    return [
      ...kids("L")
        .sort(byId)
        .flatMap((k) => walk(k.id)),
      at,
      ...right.flatMap((k) => walk(k.id)),
    ];
  };
  let rights: string[] = ["start"];
  const todo = [...items];
  while (todo.length > 0) {
    const ready = todo.findIndex(
      (t) => rights.includes(t.parent) && (t.right === null || rights.includes(t.right)),
    );
    placed.push(...todo.splice(ready, 1));
    rights = walk("start");
  }
  const values = new Map(items.map((i) => [i.id, i.value]));
  return rights.map((id) => values.get(id) ?? "").join("");
}

describe("lists, one replica", () => {
  it("matches a plain array", () => {
    const step = fc.record({ insert: fc.boolean(), at: fc.nat(), count: fc.integer({ min: 1, max: 4 }) });
    fc.assert(
      fc.property(fc.array(step), fc.boolean(), (steps, oneTransaction) => {
        const doc = makeDoc(1);
        const list = doc.getList("t");
        const model: number[] = [];
        let next = 0;
        const run = (): void => {
          for (const s of steps) {
            if (s.insert) {
              const values = Array.from({ length: s.count }, () => next++);
              const at = s.at % (model.length + 1);
              list.insert(at, ...values);
              model.splice(at, 0, ...values);
            } else if (model.length > 0) {
              const at = s.at % model.length;
              const count = Math.min(s.count, model.length - at);
              list.delete(at, count);
              model.splice(at, count);
            }
            expect(list.toArray()).toEqual(model);
          }
        };
        if (oneTransaction) doc.transact(run);
        else run();
        expect(list.toArray()).toEqual(model);
        expect(list.length).toBe(model.length);
        expect(list.get(0)).toBe(model[0]);
        doc.debugCheckInvariants();
      }),
    );
  });

  it("rejects positions out of range", () => {
    const list = makeDoc(1).getList("t");
    list.insert(0, "a");
    for (const bad of [-1, 2, 0.5, Number.NaN])
      expect(() => list.insert(bad, "x")).toThrow(ConvergeValueError);
    expect(() => list.delete(0, 2)).toThrow(ConvergeValueError);
    expect(() => list.delete(2, 0)).toThrow(ConvergeValueError);
  });
});

describe("FugueMax order (ADR 0001 §1, ADR 0006 §4.11)", () => {
  it("orders right siblings by reverse right origin, whatever the client IDs", () => {
    for (const [first, second] of [
      [10, 20],
      [20, 10],
    ] as const) {
      const base = makeDoc(1);
      base.getList("t").insert(0, "b");
      const near = makeDoc(2);
      const far = makeDoc(3);
      sync(base, near);
      sync(base, far);
      near.getList("t").insert(0, "a");
      far.getList("t").insert(0, "c");
      // `x` is typed after "a" by someone who only sees "ab"; `y` by someone who sees "acb".
      const x = makeDoc(first);
      sync(x, near);
      x.getList("t").insert(1, "x");
      const y = makeDoc(second);
      sync(y, near);
      sync(y, far);
      expect(text(y)).toBe("acb");
      y.getList("t").insert(1, "y");
      sync(x, y);
      // Fugue would order x and y by ID and give "ayxcb" in the second case.
      expect(text(x)).toBe("axycb");
      expect(text(y)).toBe("axycb");
      expect(naiveOrder(x)).toBe("axycb");
    }
  });

  it("keeps concurrent runs contiguous, typed forwards or backwards", () => {
    const typed = fc.record({ word: fc.constantFrom("a", "bb", "ccc", "dddd"), backwards: fc.boolean() });
    fc.assert(
      fc.property(
        fc.array(typed, { minLength: 2, maxLength: 4 }),
        fc.nat({ max: 2 }),
        fc.boolean(),
        (runs, at, uniform) => {
          const base = makeDoc(100);
          base.getList("t").insert(0, "<", ">");
          const docs = runs.map((run, r) => {
            const doc = makeDoc(r + 1);
            sync(doc, base);
            // Letters are unique per replica and record the reading order: "0a", "1a", ...
            const cells = [...run.word].map((_, i) => `[${r}${i}]`);
            const backwards = uniform ? runs[0]?.backwards : run.backwards;
            if (backwards) for (const c of [...cells].reverse()) doc.getList("t").insert(at, c);
            else for (const [i, c] of cells.entries()) doc.getList("t").insert(at + i, c);
            return { doc, expected: cells.join("") };
          });
          for (const { doc } of docs) sync(base, doc);
          for (const { expected } of docs) expect(text(base)).toContain(expected);
          expect(naiveOrder(base)).toBe(text(base));
        },
      ),
    );
  });

  it("matches the naive oracle after random concurrent edits", () => {
    const step = fc.record({
      r: fc.nat({ max: 3 }),
      kind: fc.nat({ max: 5 }),
      at: fc.nat({ max: 50 }),
      from: fc.nat({ max: 3 }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 30, maxLength: 40 }), (steps) => {
        const docs = [3, 1, 4, 2].map((client) => makeDoc(client));
        steps.forEach(({ r, kind, at, from }, i) => {
          const doc = docs[r] as Doc;
          const list = doc.getList("t");
          // One-way syncs leave replicas with partial views, which is where right origins differ.
          if (kind < 2) doc.applyUpdate((docs[from] as Doc).encodeUpdateFrom(doc.stateVector()));
          else if (kind === 2 && list.length > 0) list.delete(at % list.length, 1);
          else list.insert(kind < 4 ? at % Math.min(list.length + 1, 3) : at % (list.length + 1), `(${i})`);
        });
        const all = makeDoc(9);
        for (const doc of docs) all.applyUpdate(doc.encodeUpdateFrom(all.stateVector()));
        for (const doc of [...docs, all]) expect(text(doc)).toBe(naiveOrder(doc));
      }),
      { numRuns: 300 },
    );
  });
});
