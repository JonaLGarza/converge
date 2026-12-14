import fc from "fast-check";
import type { OpSpec, ScalarValue, Scenario, Step } from "./scenario.ts";

/**
 * Scenario generator, phase-0 skeleton (ADR 0006 §3).
 *
 * Implemented now: the shape of scenarios, the small-scope replica count and the 90/9/1 size mix.
 * Planned for phase 1: hot-spot gap bias (~30% of inserts), ops against dying containers, and
 * coverage-label driven tuning.
 */

const frac = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });

const scalar: fc.Arbitrary<ScalarValue> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1000, max: 1000 }),
  fc.string({ maxLength: 4 }),
);

export const opSpecArb: fc.Arbitrary<OpSpec> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("set" as const),
      container: frac,
      key: fc.nat(2),
      value: scalar,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("delete" as const), container: frac, key: fc.nat(2) }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("createMap" as const), container: frac }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      container: frac,
      at: frac,
      values: fc.array(scalar, { minLength: 1, maxLength: 3 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("listDelete" as const),
      container: frac,
      at: frac,
      count: fc.integer({ min: 1, max: 3 }),
    }),
  },
);

function stepArb(replicas: number): fc.Arbitrary<Step> {
  const r = fc.nat(replicas - 1);
  return fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        t: fc.constant("local" as const),
        r,
        txn: fc.array(opSpecArb, { minLength: 1, maxLength: 3 }),
      }),
    },
    {
      weight: 5,
      arbitrary: fc.record({
        t: fc.constantFrom("deliver" as const, "dup" as const, "drop" as const),
        from: r,
        to: r,
        pick: fc.nat(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ t: fc.constant("partition" as const), groups: partitionArb(replicas) }),
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("heal" as const) }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant("sync" as const), a: r, b: r }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("relay" as const), r }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("reload" as const), r }) },
  );
}

function partitionArb(replicas: number): fc.Arbitrary<number[][]> {
  return fc.array(fc.nat(1), { minLength: replicas, maxLength: replicas }).map((side) => {
    const groups: number[][] = [[], []];
    side.forEach((g, replica) => {
      groups[g]?.push(replica);
    });
    return groups.filter((g) => g.length > 0);
  });
}

/** Size mix from ADR 0006 §3: 90% ≤ 40 steps, 9% ≤ 200, 1% ≤ 1,000. */
const maxStepsArb: fc.Arbitrary<number> = fc.oneof(
  { weight: 90, arbitrary: fc.constant(40) },
  { weight: 9, arbitrary: fc.constant(200) },
  { weight: 1, arbitrary: fc.constant(1000) },
);

export interface ScenarioArbOptions {
  /** Override the size mix, e.g. for fast unit tests. */
  readonly maxSteps?: number;
}

export function scenarioArb(options: ScenarioArbOptions = {}): fc.Arbitrary<Scenario> {
  const replicasArb = fc.oneof(
    { weight: 6, arbitrary: fc.constant(2) },
    { weight: 3, arbitrary: fc.constant(3) },
    { weight: 1, arbitrary: fc.constant(4) },
  );
  return fc
    .tuple(replicasArb, options.maxSteps === undefined ? maxStepsArb : fc.constant(options.maxSteps))
    .chain(([replicas, maxSteps]) =>
      fc.record({
        v: fc.constant(1 as const),
        replicas: fc.constant(replicas),
        clientIdOrder: fc.shuffledSubarray([...Array(replicas).keys()], {
          minLength: replicas,
          maxLength: replicas,
        }),
        steps: fc.array(stepArb(replicas), { maxLength: maxSteps }),
      }),
    );
}
