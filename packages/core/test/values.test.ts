import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConvergeValueError, compareUtf8, hasLoneSurrogate, normalizePrimitive } from "../src/index.ts";

const utf8 = new TextEncoder();

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

describe("values (ADR 0001 §7)", () => {
  it("rejects NaN and ±Infinity", () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => normalizePrimitive(v)).toThrow(ConvergeValueError);
    }
  });

  it("normalises -0 to +0", () => {
    expect(Object.is(normalizePrimitive(-0), 0)).toBe(true);
  });

  it("rejects lone surrogates and accepts well-formed pairs", () => {
    expect(hasLoneSurrogate("a\uD800b")).toBe(true);
    expect(hasLoneSurrogate("\uDC00")).toBe(true);
    expect(hasLoneSurrogate("😀")).toBe(false);
    expect(() => normalizePrimitive("x\uDFFF")).toThrow(ConvergeValueError);
  });

  it("rejects undefined, objects and arrays", () => {
    for (const v of [undefined, {}, [], () => 0]) {
      expect(() => normalizePrimitive(v)).toThrow(ConvergeValueError);
    }
  });

  it("finite numbers round-trip unchanged except -0", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (x) => {
        const out = normalizePrimitive(x);
        expect(out).toBe(x === 0 ? 0 : x);
      }),
    );
  });

  it("compareUtf8 agrees with byte-wise UTF-8 comparison", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), fc.string({ unit: "grapheme" }), (a, b) => {
        expect(Math.sign(compareUtf8(a, b))).toBe(compareBytes(utf8.encode(a), utf8.encode(b)));
      }),
    );
  });
});
