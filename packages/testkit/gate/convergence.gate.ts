import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  COVERAGE_LABELS,
  type CoverageLabel,
  DEFAULT_LABEL_MINIMUM,
  GENERATOR_VERSION,
  PENDING_LABELS,
  runScenario,
  scenarioArb,
} from "../src/index.ts";
import config from "./seeds.json" with { type: "json" };

/**
 * Convergence gate (ADR 0006 §4, §6, §9): `scenarios` generated scenarios, split evenly over the
 * fixed seeds, must all converge, and every coverage label must reach its minimum.
 *
 * - CONVERGE_SHARD="i/n" (1-based) runs every n-th seed.
 * - CONVERGE_SCENARIOS overrides the total; the mutant check uses 1,000.
 * - CONVERGE_MUTANT injects a bug into the core (see `mutants.ts`); the gate must then fail.
 */
const shardSpec = process.env["CONVERGE_SHARD"] ?? "1/1";
const shardMatch = /^(\d+)\/(\d+)$/.exec(shardSpec);
const shard = Number(shardMatch?.[1]);
const total = Number(shardMatch?.[2]);
if (!shardMatch || shard < 1 || shard > total) {
  throw new Error(`CONVERGE_SHARD must be "i/n" with 1 <= i <= n, got "${shardSpec}"`);
}
const seeds = config.seeds.filter((_, i) => i % total === shard - 1);
if (seeds.length === 0) throw new Error(`shard ${shardSpec} selects no seeds; the gate would pass vacuously`);

const scenarios = Number(process.env["CONVERGE_SCENARIOS"] ?? config.scenarios);
const perSeed = scenarios / config.seeds.length;
if (!Number.isInteger(perSeed) || perSeed < 1) {
  throw new Error(`${scenarios} scenarios cannot be split evenly over ${config.seeds.length} seeds`);
}
const mutant = process.env["CONVERGE_MUTANT"];

describe(`convergence gate shard ${shard}/${total}`, () => {
  const hits = new Map<CoverageLabel, number>();
  let ran = 0;

  it("seed list matches the generator version", () => {
    expect(config.generatorVersion).toBe(GENERATOR_VERSION);
  });

  it("runs the requested core: the real one, or the mutant", () => {
    expect((globalThis as { convergeMutant?: string }).convergeMutant).toBe(mutant);
  });

  for (const seed of seeds) {
    it(`seed ${seed}: ${perSeed} scenarios converge`, () => {
      const started = performance.now();
      const before = ran;
      const result = fc.check(
        fc.property(scenarioArb(), (scenario) => {
          const { converged, labels } = runScenario(scenario);
          ran++;
          for (const label of labels) hits.set(label, (hits.get(label) ?? 0) + 1);
          return converged;
        }),
        // A mutant only has to be caught, not shrunk.
        { seed, numRuns: perSeed, endOnFailure: mutant !== undefined },
      );
      if (result.failed) {
        const scenario = result.counterexample?.[0];
        const failure = scenario === undefined ? result.errorInstance : runScenario(scenario).failures.join();
        const path = `packages/testkit/corpus/<date>-<slug>.json`;
        throw new Error(
          `SCENARIO FAILED: ${failure}\nSave this as ${path} and run "pnpm testkit replay <file>":\n${JSON.stringify(scenario)}`,
        );
      }
      expect(ran - before).toBe(perSeed);
      const perSecond = Math.round(perSeed / ((performance.now() - started) / 1000));
      console.log(`seed ${seed}: ${perSeed} scenarios converged (${perSecond}/s)`);
    });
  }

  it("every coverage label reaches its minimum", () => {
    const shares = COVERAGE_LABELS.map((label) => ({ label, share: (hits.get(label) ?? 0) / ran }));
    for (const { label, share } of shares) {
      const note = PENDING_LABELS.has(label) ? " (pending, not enforced)" : "";
      console.log(`${label}: ${(share * 100).toFixed(1)}%${note}`);
    }
    const low = shares.filter((s) => !PENDING_LABELS.has(s.label) && s.share < DEFAULT_LABEL_MINIMUM);
    expect(low).toEqual([]);
  });
});
