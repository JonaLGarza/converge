/**
 * Coverage labels (ADR 0006 §6). The gate fails if any label is hit by fewer than its minimum
 * share of scenarios (default 5%). The runner sets them.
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

/**
 * Labels that cannot be hit yet, reported but not enforced. Equal z-keys need the fractional-key
 * helper `between()` (ADR 0001 §10), which the core does not have. Phase 1 stays open until it does.
 */
export const PENDING_LABELS: ReadonlySet<CoverageLabel> = new Set(["equalZKeys"]);
