import { Doc, isClientId } from "@converge/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseScenario, scenarioArb, seededRng } from "../src/index.ts";

describe("scenario generator (ADR 0006 §1, §3)", () => {
  it("every generated scenario is valid, pure JSON and survives a JSON round-trip", () => {
    fc.assert(
      fc.property(scenarioArb({ maxSteps: 40 }), (scenario) => {
        const roundTripped: unknown = JSON.parse(JSON.stringify(scenario));
        expect(roundTripped).toEqual(scenario);
        expect(parseScenario(roundTripped)).toEqual({ ok: true, scenario });
      }),
      { numRuns: 200 },
    );
  });

  it("removing any prefix of steps keeps the scenario valid (relative references)", () => {
    fc.assert(
      fc.property(scenarioArb({ maxSteps: 20 }), fc.nat(), (scenario, cut) => {
        const k = scenario.steps.length === 0 ? 0 : cut % scenario.steps.length;
        expect(parseScenario({ ...scenario, steps: scenario.steps.slice(k) }).ok).toBe(true);
      }),
    );
  });

  it("rejects malformed input without throwing", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (junk) => {
        expect(() => parseScenario(junk)).not.toThrow();
      }),
    );
    expect(parseScenario({ v: 2 }).ok).toBe(false);
  });
});

describe("injected determinism (ADR 0005 §1)", () => {
  it("seededRng is reproducible and stays in [0, 1)", () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const a = seededRng(seed);
        const b = seededRng(seed);
        for (let i = 0; i < 32; i++) {
          const x = a();
          expect(x).toBe(b());
          expect(x >= 0 && x < 1).toBe(true);
        }
      }),
    );
  });

  it("a Doc built from a seed always gets the same valid clientId", () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const a = new Doc({ rng: seededRng(seed), now: () => 0 });
        const b = new Doc({ rng: seededRng(seed), now: () => 0 });
        expect(isClientId(a.clientId)).toBe(true);
        expect(a.clientId).toBe(b.clientId);
      }),
    );
  });
});
