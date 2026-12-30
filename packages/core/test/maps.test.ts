import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Absent, ConvergeReentrancyError, ConvergeValueError, containerKey, rootId } from "../src/index.ts";
import { hex, makeDoc, primitiveArb, sync } from "./helpers.ts";

describe("LWW maps (ADR 0001 §2)", () => {
  it("matches a plain Map for one replica", () => {
    const step = fc.record({
      key: fc.constantFrom("a", "b", "\u{1f600}", "\uffee", "__proto__"),
      value: fc.option(primitiveArb, { nil: undefined }),
    });
    fc.assert(
      fc.property(fc.array(step), (steps) => {
        const doc = makeDoc(1);
        const map = doc.getMap("m");
        const model = new Map<string, unknown>();
        for (const { key, value } of steps) {
          if (value === undefined) {
            map.delete(key);
            model.delete(key);
          } else {
            map.set(key, value);
            model.set(key, Object.is(value, -0) ? 0 : value);
          }
        }
        expect(new Map(map.keys().map((k) => [k, map.get(k)]))).toEqual(model);
        expect(map.toJSON()).toEqual(Object.fromEntries(model));
        doc.debugCheckInvariants();
      }),
    );
  });

  it("breaks ties by clientId and lets a later wall clock win", () => {
    const low = makeDoc(1);
    const high = makeDoc(2);
    low.getMap("m").set("k", "low");
    high.getMap("m").set("k", "high");
    sync(low, high);
    expect(low.getMap("m").get("k")).toBe("high");

    const early = makeDoc(9, () => 1_000);
    const late = makeDoc(3, () => 2_000);
    for (let i = 0; i < 50; i++) early.getMap("m").set("k", i);
    late.getMap("m").set("k", "offline but later");
    sync(early, late);
    expect(early.getMap("m").get("k")).toBe("offline but later");
  });

  it("a local write beats everything the replica has seen, even with a slow clock", () => {
    const fast = makeDoc(9, () => 1_000_000);
    const slow = makeDoc(1, () => 5);
    fast.getMap("m").set("k", "fast");
    sync(fast, slow);
    slow.getMap("m").set("k", "slow");
    sync(fast, slow);
    expect(fast.getMap("m").get("k")).toBe("slow");
  });

  it("never shares byte arrays with the caller", () => {
    const map = makeDoc(1).getMap("m");
    const bytes = new Uint8Array([1, 2]);
    map.set("k", bytes);
    bytes[0] = 9;
    const read = map.get("k") as Uint8Array;
    read[1] = 9;
    expect(map.get("k")).toEqual(new Uint8Array([1, 2]));
  });
});

describe("transactions (ADR 0005 §3)", () => {
  it("coalesces writes to a key, and reads see pending writes, null included", () => {
    const doc = makeDoc(1);
    const map = doc.getMap("m");
    map.set("k", 1);
    const result = doc.transact(() => {
      map.set("k", 2);
      map.set("k", null);
      map.set("gone", 1);
      map.delete("gone");
      expect(map.get("k")).toBeNull();
      expect(map.keys()).toEqual(["k"]);
    });
    expect(result.opCount).toBe(1);
    expect(result.before.get(map.id)).toEqual(new Map([["k", 1]]));
    expect(map.get("k")).toBeNull();
    expect(doc.transact(() => map.set("k", 3)).before.get(map.id)).toEqual(new Map([["k", null]]));
    expect(doc.transact(() => map.set("new", 3)).before.get(map.id)).toEqual(new Map([["new", Absent]]));
  });

  it("cancels an insert deleted in the same transaction", () => {
    const doc = makeDoc(1);
    const list = doc.getList("l");
    list.insert(0, "a", "b");
    const { opCount } = doc.transact(() => {
      list.insert(1, "x", "y", "z");
      list.delete(2, 1);
      list.delete(0, 1);
      expect(list.toArray()).toEqual(["x", "z", "b"]);
    });
    expect(opCount).toBe(3);
    expect(list.toArray()).toEqual(["x", "z", "b"]);
    doc.debugCheckInvariants();
  });

  it("rolls back completely when the function throws", () => {
    const doc = makeDoc(1);
    const map = doc.getMap("m");
    map.set("k", 1);
    const before = hex(doc.encodeState());
    expect(() =>
      doc.transact(() => {
        map.set("k", 2);
        doc.getMap(map.createMap()).set("x", 1);
        doc.getList("l").insert(0, 1);
        map.set("bad", Number.NaN);
      }),
    ).toThrow(ConvergeValueError);
    expect(hex(doc.encodeState())).toBe(before);
    expect(map.toJSON()).toEqual({ k: 1 });
  });

  it("an empty transaction makes no block and no event", () => {
    const doc = makeDoc(1);
    let events = 0;
    doc.on("update", () => events++);
    doc.on("change", () => events++);
    const { opCount, update } = doc.transact(() => doc.getMap("m").delete("nothing"));
    expect([opCount, events, doc.version, doc.stateVector().size]).toEqual([0, 0, 0, 0]);
    expect(makeDoc(2).applyUpdate(update)).toEqual({ integrated: 0, buffered: 0, overflowed: false });
  });

  it("rejects nesting, and mutation from a listener", () => {
    const doc = makeDoc(1);
    expect(() => doc.transact(() => doc.transact(() => {}))).toThrow(ConvergeReentrancyError);
    const off = doc.on("change", () => doc.getMap("m").set("again", 1));
    expect(() => doc.getMap("m").set("k", 1)).toThrow(ConvergeReentrancyError);
    off();
    doc.getMap("m").set("k", 2);
    expect(doc.getMap("m").toJSON()).toEqual({ k: 2 });
  });
});

describe("nested maps and references (ADR 0001 §5, ADR 0007 §1-2)", () => {
  it("creates a map under its own ID and fills it in the same transaction", () => {
    const doc = makeDoc(1);
    const shapes = doc.getMap("shapes");
    const { opCount } = doc.transact(() => {
      shapes.set("first", true);
      const shape = doc.getMap(shapes.createMap());
      shape.set("fill", "red");
      expect(shapes.toJSON()).toEqual({ first: true, [containerKey(shape.id)]: { fill: "red" } });
    });
    expect(opCount).toBe(3);
    const other = makeDoc(2);
    sync(doc, other);
    expect(other.getMap("shapes").toJSON()).toEqual(shapes.toJSON());
  });

  it("a dead map keeps receiving ops and can be resurrected", () => {
    const a = makeDoc(1);
    const b = makeDoc(2);
    const id = a.getMap("shapes").createMap();
    sync(a, b);
    const events: string[] = [];
    b.on("change", (ev) => {
      events.push(
        ...ev.created.map((c) => `+${containerKey(c)}`),
        ...ev.died.map((c) => `-${containerKey(c)}`),
      );
    });
    a.getMap("shapes").delete(containerKey(id));
    b.getMap(id).set("fill", "blue");
    sync(a, b);
    expect(b.getMap("shapes").toJSON()).toEqual({});
    expect(hex(a.encodeState())).toBe(hex(b.encodeState()));
    a.getMap("shapes").setRef(containerKey(id), id);
    sync(a, b);
    expect(b.getMap("shapes").toJSON()).toEqual({ [containerKey(id)]: { fill: "blue" } });
    expect(events).toEqual([`-${containerKey(id)}`, `+${containerKey(id)}`]);
  });

  it("uses the same ID object in the API, the events and the results", () => {
    const doc = makeDoc(1);
    const shapes = doc.getMap("shapes");
    const seen: unknown[] = [];
    doc.on("change", (ev) => seen.push(...ev.created, ...ev.changed.keys(), ...ev.listDeltas.keys()));
    let id: unknown;
    doc.transact(() => {
      const created = shapes.createMap();
      id = created;
      doc.getMap(created).set("x", 1);
      doc.getList("l").insert(0, 1);
    });
    expect(new Set(seen)).toEqual(new Set([id, shapes.id, doc.getList("l").id]));
    expect(seen.includes(id) && seen.includes(shapes.id) && seen.includes(doc.getList("l").id)).toBe(true);
  });

  it("renders a reference cycle as null", () => {
    const doc = makeDoc(1);
    const outer = doc.getMap(doc.getMap("shapes").createMap());
    const inner = doc.getMap(outer.createMap());
    inner.setRef("up", outer.id);
    expect(outer.toJSON()).toEqual({ [containerKey(inner.id)]: { up: null } });
  });

  it("rejects unknown maps, lists and root references", () => {
    const doc = makeDoc(1);
    const other = makeDoc(2);
    const foreign = other.getMap("m").createMap();
    expect(() => doc.getMap(foreign)).toThrow(ConvergeValueError);
    expect(() => doc.getMap(rootId("list", "l"))).toThrow(ConvergeValueError);
    expect(() => doc.getMap("m").setRef("k", foreign)).toThrow(ConvergeValueError);
    expect(() => doc.getMap("m").set("k", { ref: rootId("map", "m") })).toThrow(ConvergeValueError);
  });
});
