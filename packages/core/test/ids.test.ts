import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ConvergeValueError,
  compareLww,
  Doc,
  generateClientId,
  isClientId,
  MAX_CLIENT_ID,
  NotImplementedError,
  nextLamport,
} from "../src/index.ts";

describe("clientId generation (ADR 0001 §4, ADR 0005 §1)", () => {
  it("maps any rng output in [0, 1) to a valid clientId", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), (r) => {
        const id = generateClientId(() => r);
        expect(isClientId(id)).toBe(true);
        expect(id).toBeLessThanOrEqual(MAX_CLIENT_ID);
      }),
    );
  });

  it("rejects out-of-contract rng output", () => {
    for (const r of [1, -0.1, Number.NaN]) {
      expect(() => generateClientId(() => r)).toThrow(ConvergeValueError);
    }
  });

  it("Doc is deterministic for an injected rng", () => {
    const a = new Doc({ rng: () => 0.25, now: () => 0 });
    const b = new Doc({ rng: () => 0.25, now: () => 0 });
    expect(a.clientId).toBe(b.clientId);
  });

  it("unimplemented API throws NotImplementedError (phase 1)", () => {
    const doc = new Doc({ rng: () => 0.5, now: () => 0 });
    expect(() => doc.getMap("shapes")).toThrow(NotImplementedError);
  });
});

describe("Lamport and LWW (ADR 0001 §2)", () => {
  it("nextLamport is strictly greater than maxSeen and at least now()", () => {
    fc.assert(
      fc.property(fc.nat(), fc.nat(), (maxSeen, wall) => {
        const l = nextLamport(maxSeen, () => wall);
        expect(l).toBeGreaterThan(maxSeen);
        expect(l).toBeGreaterThanOrEqual(wall);
      }),
    );
  });

  it("compareLww is a total order by (lamport, clientId)", () => {
    const stamp = fc.record({
      lamport: fc.nat(),
      client: fc.integer({ min: 1, max: 1000 }).map((n) => generateClientId(() => n / 1001)),
    });
    fc.assert(
      fc.property(stamp, stamp, (a, b) => {
        expect(Math.sign(compareLww(a, b)) + Math.sign(compareLww(b, a))).toBe(0);
      }),
    );
  });
});
