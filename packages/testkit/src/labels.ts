/**
 * Coverage labels (ADR 0006 §6). The gate fails if any label is hit by fewer than its minimum
 * share of scenarios (default 5%). Counting is implemented in phase 1 together with the runner.
 */
export const COVERAGE_LABELS = [
  "concurrentSameKey",
  "concurrentSameGap",
  "opOnDeadContainer",
  "outOfCausalOrder",
  "duplicateDelivery",
  "partialOverlapUpdate",
  "equalZKeys",
  "reloadMidScenario",
  "relayNonContiguous",
] as const;

export type CoverageLabel = (typeof COVERAGE_LABELS)[number];

export const DEFAULT_LABEL_MINIMUM = 0.05;
