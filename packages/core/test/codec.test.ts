import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConvergeDecodeError, ConvergeValueError, Doc } from "../src/index.ts";
import { applyEdit, editArb, hex, makeDoc } from "./helpers.ts";

const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h.replaceAll(" ", ""), "hex"));

describe("codec (ADR 0002 §10, ADR 0007 §5)", () => {
  it("golden state", () => {
    const doc = makeDoc(300);
    doc.transact(() => {
      const shape = doc.getMap(doc.getMap("s").createMap());
      shape.set("x", 1.5);
      doc.getList("l").insert(0, "é", true);
    });
    doc.getMap("s").set("old", null);
    doc.getMap("s").delete("old");
    doc.getList("l").delete(1, 1);
    expect(hex(doc.encodeState())).toBe(
      [
        "435601", // "CV", version 1
        "01", // one block
        "ac02 00 07 01 2d", // client 300, start 0, 7 ops, Lamport 1, 45 bytes
        "06 00 0173", // create a map in root "s"
        "04 ac0200 0178 03 000000000000f83f", // set "x" = 1.5 in it
        "01 03 016c 04 02c3a9", // insert "é" at the start of root list "l"
        "02 01 ac0202", // a deleted element after it, without its value
        "00", // the superseded write of "old"
        "05 00 0173 036f6c64", // delete "old"
        "03 ac0203", // delete the element
      ]
        .join("")
        .replaceAll(" ", ""),
    );
  });

  it("rejects malformed input with a typed error and leaves the document unchanged", () => {
    const cases = {
      empty: "",
      "trailing bytes": "00 00",
      "overlong varint": "80 00",
      "varint above 2^53-1": "01 8080808080808010 00 01 01 01 00",
      "client 0": "01 00 00 01 01 01 00",
      "empty block": "01 01 00 00 01 00",
      "more ops than bytes": "01 01 00 05 01 01 00",
      "unknown op": "01 01 00 01 01 01 09",
      "trailing bytes in payload": "01 01 00 01 01 02 00 00",
      "payload longer than input": "01 01 00 01 01 7f 00",
      "op that depends on itself": "01 01 00 01 01 03 03 01 00",
      NaN: "01 01 00 01 01 0f 04 00 0173 0178 03 000000000000f87f",
      "negative zero": "01 01 00 01 01 0f 04 00 0173 0178 03 0000000000000080",
      "overlong UTF-8": "01 01 00 01 01 05 06 00 02 c080",
      "UTF-8 surrogate": "01 01 00 01 01 06 06 00 03 eda080",
    };
    const doc = makeDoc(1);
    doc.getMap("m").set("k", 1);
    const before = hex(doc.encodeState());
    for (const [name, input] of Object.entries(cases)) {
      expect(() => doc.applyUpdate(bytes(input)), name).toThrow(ConvergeDecodeError);
    }
    expect(hex(doc.encodeState())).toBe(before);
    expect(() => Doc.load(bytes("435602 00"))).toThrow(ConvergeDecodeError);
    // Starts at counter 1, so op 0 is missing.
    expect(() => Doc.load(bytes("435601 01 01 01 01 01 01 00"))).toThrow(ConvergeDecodeError);
  });

  it("decoding is total: random and corrupted bytes never break a document", () => {
    const corrupt = fc.record({
      edits: fc.array(editArb, { minLength: 1, maxLength: 12 }),
      flips: fc.array(fc.tuple(fc.nat(), fc.nat({ max: 255 })), { minLength: 1, maxLength: 3 }),
      cut: fc.option(fc.nat()),
    });
    const survive = (input: Uint8Array): void => {
      const doc = makeDoc(1);
      try {
        doc.applyUpdate(input);
      } catch (error) {
        expect(error).toBeInstanceOf(ConvergeDecodeError);
      }
      doc.debugCheckInvariants();
      doc.getMap("shapes").toJSON();
      // Whatever was accepted must reload to the same bytes.
      const state = doc.encodeState();
      expect(hex(Doc.load(state, { rng: () => 0.7 }).encodeState())).toBe(hex(state));
    };
    fc.assert(fc.property(fc.uint8Array({ maxLength: 40 }), survive), { numRuns: 1_000 });
    fc.assert(
      fc.property(corrupt, ({ edits, flips, cut }) => {
        const doc = makeDoc(5);
        for (const e of edits) applyEdit(doc, e);
        const update = doc.encodeUpdateFrom(new Map());
        for (const [at, value] of flips) update[at % update.length] = value;
        survive(cut === null ? update : update.slice(0, cut % update.length));
      }),
      { numRuns: 1_000 },
    );
  });

  it("an insert whose right origin is in another list has no effect", () => {
    const doc = makeDoc(1);
    // Insert null in "a", then in "b" with the first element as its right origin.
    doc.applyUpdate(bytes("01 02 00 02 01 0c 01 03 0161 00 01 04 0162 02 00 00"));
    expect(doc.getList("a").toArray()).toEqual([null]);
    expect(doc.getList("b").toArray()).toEqual([]);
    expect(doc.stateVector()).toEqual(new Map([[2, 2]]));
    doc.debugCheckInvariants();
  });

  it("load draws a clientId that the state does not use", () => {
    const doc = new Doc({ rng: () => 0.5, now: () => 0 });
    doc.getMap("m").set("k", 1);
    const draws = [0.5, 0.5, 0.25];
    const loaded = Doc.load(doc.encodeState(), { rng: () => draws.shift() ?? 0 });
    expect(loaded.stateVector().has(loaded.clientId)).toBe(false);
    expect(() => Doc.load(doc.encodeState(), { rng: () => 0.5 })).toThrow(ConvergeValueError);
  });
});
