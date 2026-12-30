/**
 * @converge/testkit: scenario format, generator, models and oracles (ADR 0006).
 * Dev dependency only: nothing in production may import it (ADR 0004 §2).
 */
export { opSpecArb, type ScenarioArbOptions, scenarioArb } from "./arbitraries.ts";
export type { NetworkModel, ScenarioOutcome, ScenarioRunner } from "./harness.ts";
export { COVERAGE_LABELS, type CoverageLabel, DEFAULT_LABEL_MINIMUM, PENDING_LABELS } from "./labels.ts";
export { createNetwork, type IngestResult, RelayModel } from "./network.ts";
export { type Expected, Model, naiveFugueMax, type PublishedOp } from "./oracle.ts";
export { type ManualClock, manualClock, seededRng } from "./rng.ts";
export { runScenario } from "./runner.ts";
export {
  type Frac,
  GENERATOR_VERSION,
  type OpSpec,
  type ScalarValue,
  type Scenario,
  type Step,
} from "./scenario.ts";
export { type ParseResult, parseScenario } from "./validate.ts";
export { type Id, type RawBlock, readBlocks, sliceBlock, writeBlocks } from "./wire.ts";
