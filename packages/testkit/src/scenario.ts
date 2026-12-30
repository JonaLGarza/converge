/**
 * Scenario format v1 (ADR 0006 §1). Pure JSON: a scenario file is the reproducer, never a seed.
 *
 * Positions and targets are fractions in `[0, 1)` or indices that are resolved modulo whatever is
 * live when the step runs. Deleting earlier steps therefore never invalidates later ones, which is
 * what lets fast-check's built-in array shrinking produce minimal counterexamples.
 */

/** Relative reference to a live container, map key or list position. */
export type Frac = number;

export type ScalarValue = null | boolean | number | string;

export type OpSpec =
  | { kind: "set"; container: Frac; key: number; value: ScalarValue }
  | { kind: "delete"; container: Frac; key: number }
  | { kind: "createMap"; container: Frac }
  | { kind: "insert"; container: Frac; at: Frac; values: ScalarValue[] }
  | { kind: "listDelete"; container: Frac; at: Frac; count: number }
  /**
   * Moves the shape `container` in z-order, to the gap `at` between the others (ADR 0008). "tie" is
   * the lowest gap between two shapes with equal keys, or the front if there is none.
   */
  | { kind: "reorder"; container: Frac; at: Frac | "tie" };

export type Step =
  | { t: "local"; r: number; txn: OpSpec[] }
  | { t: "deliver" | "dup" | "drop"; from: number; to: number; pick: number }
  | { t: "partition"; groups: number[][] }
  | { t: "heal" }
  | { t: "sync"; a: number; b: number }
  | { t: "relay"; r: number }
  | { t: "reload"; r: number };

export interface Scenario {
  v: 1;
  replicas: number;
  /** A permutation of `0..replicas-1`: replica `clientIdOrder[i]` gets the i-th smallest clientId. */
  clientIdOrder: number[];
  steps: Step[];
}

/** Bumped whenever the generator changes; re-baselines the PR seed list (ADR 0006 §8). */
export const GENERATOR_VERSION = 3;
