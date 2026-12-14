import type { CoverageLabel } from "./labels.ts";
import type { Scenario } from "./scenario.ts";

/**
 * Contracts for the phase-1 runner (ADR 0006 §2, §4, §5). Phase 0 defines the shapes only.
 */

/** Outcome of running one scenario through replicas, the network model and quiescence. */
export interface ScenarioOutcome {
  readonly converged: boolean;
  /** Invariant ids from ADR 0006 §4 that failed, e.g. "4.1-state-vectors-equal". */
  readonly failures: readonly string[];
  readonly labels: ReadonlySet<CoverageLabel>;
}

/** Runs a scenario: injects seeded rng/clock per replica, applies steps, then quiescence. */
export type ScenarioRunner = (scenario: Scenario) => ScenarioOutcome;

/**
 * Per ordered replica pair queue (ADR 0006 §2): `deliver` pops any element, `dup` delivers
 * without popping, `drop` discards; partitions block delivery across groups.
 */
export interface NetworkModel {
  send(from: number, to: number, update: Uint8Array): void;
  deliver(from: number, to: number, pick: number): Uint8Array | undefined;
  dup(from: number, to: number, pick: number): Uint8Array | undefined;
  drop(from: number, to: number, pick: number): void;
  partition(groups: readonly (readonly number[])[]): void;
  heal(): void;
  pending(): number;
}
