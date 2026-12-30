import { describe, expect, it } from "vitest";
import {
  type Id,
  Model,
  naiveFugueMax,
  type PublishedOp,
  readBlocks,
  sliceBlock,
  writeBlocks,
} from "../src/index.ts";

const id = (client: number, counter = 0): Id => ({ client, counter });
const insert = (at: Id, parent: Id | null, side: "L" | "R", right: Id | null): PublishedOp => ({
  id: at,
  lamport: 0,
  seen: new Map(),
  op: { t: "insert", list: parent === null ? "l" : null, parent, side, right, value: "x" },
});

/** The oracle is checked by hand-worked trees before anything trusts it (ADR 0006 §5). */
describe("naive FugueMax", () => {
  it("orders right siblings by reverse right origin, not by ID", () => {
    // b, then a and c before it, then x and y after a: x has b as right origin, y has c.
    const [b, a, c] = [id(1), id(2), id(3)];
    const base = [insert(b, null, "R", null), insert(a, b, "L", null), insert(c, b, "L", null)];
    for (const [x, y] of [
      [id(10), id(20)],
      [id(20), id(10)],
    ] as const) {
      const names = new Map([
        ["1:0", "b"],
        ["2:0", "a"],
        ["3:0", "c"],
        [`${x.client}:0`, "x"],
        [`${y.client}:0`, "y"],
      ]);
      const order = naiveFugueMax([...base, insert(x, a, "R", b), insert(y, a, "R", c)]);
      expect(order.map((k) => names.get(k)).join("")).toBe("axycb");
    }
  });

  it("breaks ties between equal right origins by ID", () => {
    expect(naiveFugueMax([insert(id(2), null, "R", null), insert(id(1), null, "R", null)])).toEqual([
      "1:0",
      "2:0",
    ]);
  });

  it("keeps concurrent backward runs apart", () => {
    // Clients 1 and 2 both type "cba" backwards into an empty list.
    const run = (c: number): PublishedOp[] => [
      insert(id(c, 0), null, "R", null),
      insert(id(c, 1), id(c, 0), "L", null),
      insert(id(c, 2), id(c, 1), "L", null),
    ];
    const [one, two] = [run(1), run(2)];
    const mixed = one.flatMap((op, i) => [op, two[i] as PublishedOp]);
    expect(naiveFugueMax(mixed)).toEqual(["1:2", "1:1", "1:0", "2:2", "2:1", "2:0"]);
  });
});

describe("reference model and wire reader", () => {
  it("picks the greatest (lamport, clientId) per key", () => {
    const model = new Model();
    // set root map "s", key "k": client 1 writes true at Lamport 5, client 2 writes false at Lamport 5.
    const payload = (value: number): Uint8Array => Uint8Array.from([4, 0, 1, 0x73, 1, 0x6b, value]);
    model.publish([{ client: 1, start: 0, len: 1, lamport: 5, payload: payload(2) }], new Map());
    model.publish([{ client: 2, start: 0, len: 1, lamport: 5, payload: payload(1) }], new Map());
    expect(model.expected("s", []).map).toEqual({ k: false });
    expect(model.hasConcurrentSameKey()).toBe(true);
  });

  it("slices blocks at op boundaries and round-trips them", () => {
    const block = { client: 300, start: 4, len: 3, lamport: 9, payload: Uint8Array.from([0, 3, 7, 1, 0]) };
    expect(readBlocks(writeBlocks([block]))).toEqual([block]);
    expect(sliceBlock(block, 1, 2)).toEqual({
      client: 300,
      start: 5,
      len: 1,
      lamport: 10,
      payload: Uint8Array.from([3, 7, 1]),
    });
  });
});
