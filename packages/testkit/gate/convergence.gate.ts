import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GENERATOR_VERSION, parseScenario, scenarioArb } from "../src/index.ts";
import config from "./seeds.json" with { type: "json" };

/**
 * Convergence gate (ADR 0006 §9), phase-0 placeholder.
 *
 * Sharding: CONVERGE_SHARD="i/n" (1-based) selects every n-th seed. In phase 1 each seed drives
 * `scenarios / seeds.length` generated scenarios through the runner and the invariants of
 * ADR 0006 §4. For now it only proves the plumbing: seeds, sharding and the generator.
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
const perSeed = 50;

describe(`convergence gate shard ${shard}/${total}`, () => {
  it("seed list matches the generator version", () => {
    expect(config.generatorVersion).toBe(GENERATOR_VERSION);
  });

  for (const seed of seeds) {
    it(`seed ${seed}: generated scenarios are valid`, () => {
      const started = performance.now();
      const scenarios = fc.sample(scenarioArb(), { seed, numRuns: perSeed });
      for (const s of scenarios) expect(parseScenario(s).ok).toBe(true);
      const perSecond = Math.round(perSeed / ((performance.now() - started) / 1000));
      console.log(`seed ${seed}: ${perSeed} scenarios generated (${perSecond}/s)`);
    });
  }

  it.todo("all replicas converge after quiescence (phase 1: runner + ADR 0006 §4 invariants)");
  it.todo("coverage labels meet their minimums (phase 1: ADR 0006 §6)");
});
