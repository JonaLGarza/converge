import fc from "fast-check";
import type { OpSpec, ScalarValue, Scenario, Step } from "./scenario.ts";

/**
 * Scenario generator (ADR 0006 §3): few replicas, few keys, a hot spot for about 30% of the
 * inserts, and ops against maps that are dead or about to die. The gate measures the result with the
 * coverage labels of ADR 0006 §6. Any change here must bump `GENERATOR_VERSION`.
 */

/**
 * Uniform in `[0, 1)`. Not `fc.double`, which is uniform over the *representable* doubles: nearly all
 * of those are close to 0, so every reference would resolve to the first container or position.
 */
const frac = fc.nat(999).map((n) => n / 1000);

/** About 30% of the inserts go to one gap, so that concurrent runs meet. */
const insertAt = fc.oneof({ weight: 3, arbitrary: fc.constant(0.5) }, { weight: 7, arbitrary: frac });

/** 0-2 are the fixed keys; higher ones reach the nested maps, so that deletes and writes kill them. */
const key = fc.nat(5);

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
      key,
      value: scalar,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("delete" as const), container: frac, key }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("createMap" as const), container: frac }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      container: frac,
      at: insertAt,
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

/**
 * Ops of the list-focused scenarios: single elements in one list. FugueMax differs from
 * Fugue only when several replicas with different partial views insert after the same element, which
 * the general mix almost never produces.
 */
const listOpArb: fc.Arbitrary<OpSpec> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      container: fc.constant(0),
      at: frac,
      values: fc.array(scalar, { minLength: 1, maxLength: 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("listDelete" as const),
      container: fc.constant(0),
      at: frac,
      count: fc.constant(1),
    }),
  },
);

function stepArb(replicas: number, listFocused: boolean): fc.Arbitrary<Step> {
  const r = fc.nat(replicas - 1);
  return fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        t: fc.constant("local" as const),
        r,
        txn: listFocused
          ? fc.array(listOpArb, { minLength: 1, maxLength: 1 })
          : fc.array(opSpecArb, { minLength: 1, maxLength: 3 }),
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
  const shapeArb = fc.oneof(
    { weight: 45, arbitrary: fc.constant({ replicas: 2, listFocused: false }) },
    { weight: 20, arbitrary: fc.constant({ replicas: 3, listFocused: false }) },
    { weight: 5, arbitrary: fc.constant({ replicas: 4, listFocused: false }) },
    { weight: 15, arbitrary: fc.constant({ replicas: 3, listFocused: true }) },
    { weight: 15, arbitrary: fc.constant({ replicas: 4, listFocused: true }) },
  );
  return fc
    .tuple(shapeArb, options.maxSteps === undefined ? maxStepsArb : fc.constant(options.maxSteps))
    .chain(([{ replicas, listFocused }, maxSteps]) =>
      fc.record({
        v: fc.constant(1 as const),
        replicas: fc.constant(replicas),
        clientIdOrder: fc.shuffledSubarray([...Array(replicas).keys()], {
          minLength: replicas,
          maxLength: replicas,
        }),
        // "max": by default fast-check draws about 10 elements at most, whatever maxLength says.
        steps: fc.array(stepArb(replicas, listFocused), {
          minLength: listFocused ? Math.min(20, maxSteps) : 0,
          maxLength: maxSteps,
          size: "max",
        }),
      }),
    );
}
