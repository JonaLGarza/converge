import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeUpdate, encodeUpdate } from "../src/codec.ts";
import { type ChangeEvent, containerKey, Doc, type MapHandle, type Primitive } from "../src/index.ts";
import { applyEdit, type Edit, editArb, hex, makeDoc, primitiveArb, sync } from "./helpers.ts";

type Step =
  | { t: "edit"; r: number; edits: Edit[] }
  | { t: "deliver"; to: number; pick: number; keep: boolean }
  | { t: "sync"; a: number; b: number }
  | { t: "reload"; r: number };

const r = fc.nat({ max: 2 });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("edit" as const),
      r,
      edits: fc.array(editArb, { minLength: 1, maxLength: 3 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant("deliver" as const), to: r, pick: fc.nat(), keep: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("sync" as const), a: r, b: r }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("reload" as const), r }) },
);

/** Rebuilds the document from `change` events alone, the way a renderer would. */
class Mirror {
  readonly list: Primitive[] = [];
  readonly live: Set<string> = new Set();

  constructor(doc: Doc) {
    this.list = doc.getList("points").toArray();
    for (const id of reachable(doc)) this.live.add(id);
    doc.on("change", (ev) => this.apply(ev));
  }

  private apply(ev: ChangeEvent): void {
    for (const id of ev.created) this.live.add(containerKey(id));
    for (const id of ev.died) this.live.delete(containerKey(id));
    for (const delta of ev.listDeltas.values()) {
      let at = 0;
      for (const part of delta) {
        if ("retain" in part) at += part.retain;
        else if ("delete" in part) this.list.splice(at, part.delete);
        else {
          this.list.splice(at, 0, ...part.insert);
          at += part.insert.length;
        }
      }
    }
  }
}

function reachable(doc: Doc): Set<string> {
  const found = new Set<string>();
  const visit = (map: MapHandle): void => {
    for (const key of map.keys()) {
      const value = map.get(key);
      if (typeof value !== "object" || value === null || !("ref" in value)) continue;
      const id = containerKey(value.ref);
      if (found.has(id)) continue;
      found.add(id);
      visit(doc.getMap(value.ref));
    }
  };
  visit(doc.getMap("shapes"));
  return found;
}

function run(steps: readonly Step[]): { docs: Doc[]; updates: Uint8Array[] } {
  let clock = 0;
  let nextClient = 10;
  const now = (): number => {
    clock = (clock + 3) % 40;
    return clock;
  };
  const docs = [5, 9, 2].map((c) => makeDoc(c, now));
  const mirrors = docs.map((d) => new Mirror(d));
  const dead: MapHandle[][] = [[], [], []];
  const inbox: Uint8Array[][] = [[], [], []];
  const updates: Uint8Array[] = [];
  const doc = (i: number): Doc => docs[i] as Doc;
  for (const step of steps) {
    if (step.t === "edit") {
      const graves = dead[step.r] as MapHandle[];
      const { update } = doc(step.r).transact(() => {
        for (const e of step.edits) applyEdit(doc(step.r), e, graves);
      });
      updates.push(update);
      for (const [i, box] of inbox.entries()) if (i !== step.r) box.push(update);
    } else if (step.t === "deliver") {
      const box = inbox[step.to] as Uint8Array[];
      if (box.length === 0) continue;
      const [update] = step.keep ? [box[step.pick % box.length]] : box.splice(step.pick % box.length, 1);
      doc(step.to).applyUpdate(update as Uint8Array);
    } else if (step.t === "sync") {
      sync(doc(step.a), doc(step.b));
    } else {
      const loaded = Doc.load(doc(step.r).encodeState(), {
        rng: () => nextClient++ / Number.MAX_SAFE_INTEGER,
        now,
      });
      expect(hex(loaded.encodeState())).toBe(hex(doc(step.r).encodeState()));
      docs[step.r] = loaded;
      dead[step.r] = [];
      mirrors[step.r] = new Mirror(loaded);
    }
    docs.forEach((d, i) => {
      d.debugCheckInvariants();
      expect(mirrors[i]?.list).toEqual(d.getList("points").toArray());
      expect(mirrors[i]?.live).toEqual(reachable(d));
    });
  }
  for (let round = 0; round < 2; round++) {
    sync(doc(0), doc(1));
    sync(doc(1), doc(2));
    sync(doc(0), doc(2));
  }
  return { docs, updates };
}

const view = (doc: Doc): unknown => [doc.getMap("shapes").toJSON(), doc.getList("points").toArray()];

describe("convergence (ADR 0006 §4)", () => {
  it("replicas converge under reordering, duplicates, loss and reloads", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 40 }), (steps) => {
        const { docs } = run(steps);
        const [first, ...rest] = docs as [Doc, ...Doc[]];
        for (const doc of rest) {
          expect(doc.stateVector()).toEqual(first.stateVector());
          expect(hex(doc.encodeState())).toBe(hex(first.encodeState()));
          expect(view(doc)).toEqual(view(first));
        }
        for (const doc of docs) {
          expect(doc.applyUpdate(encodeUpdate([])).buffered).toBe(0);
          doc.debugCheckInvariants();
        }
      }),
      { numRuns: 500 },
    );
  });

  it("the state does not depend on how updates are ordered, split or repeated", () => {
    const cut = fc.array(fc.tuple(fc.nat(), fc.nat({ max: 5 })), { maxLength: 60 });
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 30 }), cut, (steps, cuts) => {
        const noReload = steps.filter((s) => s.t !== "reload");
        const { docs, updates } = run(noReload);
        const pieces: Uint8Array[] = [];
        updates.forEach((update, i) => {
          for (const block of decodeUpdate(update)) {
            const at = (cuts[i]?.[1] ?? 0) % block.ops.length;
            const tail = {
              ...block,
              start: block.start + at,
              lamport: block.lamport + at,
              ops: block.ops.slice(at),
            };
            pieces.push(encodeUpdate([tail]));
            if (at > 0) pieces.push(encodeUpdate([{ ...block, ops: block.ops.slice(0, at) }]), update);
          }
        });
        for (const [i, [swap]] of cuts.entries()) {
          if (i >= pieces.length) break;
          const j = swap % pieces.length;
          [pieces[i], pieces[j]] = [pieces[j] as Uint8Array, pieces[i] as Uint8Array];
        }
        const fresh = makeDoc(77);
        for (const piece of pieces) fresh.applyUpdate(piece);
        expect(hex(fresh.encodeState())).toBe(hex((docs[0] as Doc).encodeState()));
      }),
      { numRuns: 300 },
    );
  });

  it("the relay rule holds: a replica's own updates are contiguous (ADR 0002 §6)", () => {
    const doc = makeDoc(1);
    const blocks: { start: number; len: number }[] = [];
    doc.on("update", (bytes) => {
      for (const b of decodeUpdate(bytes)) blocks.push({ start: b.start, len: b.ops.length });
    });
    doc.getList("l").insert(0, 1, 2, 3);
    doc.getList("l").delete(0, 2);
    doc.getMap("m").set("a", 1);
    doc.getMap("m").delete("a");
    expect(blocks).toEqual([
      { start: 0, len: 3 },
      { start: 3, len: 2 },
      { start: 5, len: 1 },
      { start: 6, len: 1 },
    ]);
  });
});

describe("remote updates (ADR 0005 §4-5, ADR 0007 §6-7)", () => {
  it("buffers an op until its dependency arrives, then emits one update with both", () => {
    const a = makeDoc(1);
    const first = a.transact(() => a.getList("l").insert(0, "x")).update;
    const second = a.transact(() => a.getList("l").insert(1, "y")).update;
    const b = makeDoc(2);
    const emitted: Uint8Array[] = [];
    b.on("update", (bytes, origin) => origin === "net" && emitted.push(bytes));
    expect(b.applyUpdate(second, "net")).toEqual({ integrated: 0, buffered: 1, overflowed: false });
    expect(b.applyUpdate(second, "net").buffered).toBe(1);
    expect(b.version).toBe(0);
    expect(b.applyUpdate(first, "net")).toEqual({ integrated: 2, buffered: 0, overflowed: false });
    expect(emitted).toHaveLength(1);
    const c = makeDoc(3);
    c.applyUpdate(emitted[0] as Uint8Array);
    expect(c.getList("l").toArray()).toEqual(["x", "y"]);
  });

  it("clears the buffer over its cap and recovers with a resync", () => {
    const a = makeDoc(1);
    a.getMap("m").set("k", 0);
    const missing = a.stateVector();
    for (let i = 1; i <= 4; i++) a.getMap("m").set(`k${i}`, i);
    const b = new Doc({ rng: () => 0.1, now: () => 0, pendingLimits: { ops: 3, bytes: 1_000 } });
    expect(b.applyUpdate(a.encodeUpdateFrom(missing))).toEqual({
      integrated: 0,
      buffered: 0,
      overflowed: true,
    });
    b.debugCheckInvariants();
    b.applyUpdate(a.encodeUpdateFrom(b.stateVector()));
    expect(hex(b.encodeState())).toBe(hex(a.encodeState()));
  });

  it("runs every listener even if one throws, and the change stays applied", () => {
    const doc = makeDoc(1);
    let calls = 0;
    doc.on("change", () => {
      throw new Error("listener failed");
    });
    doc.on("change", () => calls++);
    expect(() => doc.getMap("m").set("k", 1)).toThrow("listener failed");
    expect(calls).toBe(1);
    expect(doc.getMap("m").get("k")).toBe(1);
  });

  it("does not leak superseded values, and round-trips any value", () => {
    const doc = makeDoc(1);
    doc.getMap("m").set("k", "secret");
    doc.getMap("m").set("k", "public");
    doc.getList("l").insert(0, "secret");
    doc.getList("l").delete(0, 1);
    expect(Buffer.from(doc.encodeState()).includes("secret")).toBe(false);
    fc.assert(
      fc.property(primitiveArb, (value) => {
        const a = makeDoc(1);
        a.getMap("m").set("k", value);
        expect(
          Doc.load(a.encodeState(), { rng: () => 0.9 })
            .getMap("m")
            .get("k"),
        ).toEqual(a.getMap("m").get("k"));
      }),
    );
  });
});
