/**
 * `pnpm testkit replay <file.json>`     runs one scenario and prints its outcome (ADR 0006 §8)
 * `pnpm testkit soak [count] [seed]`    runs `count` scenarios, by default 1,000,000 from a random seed
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import fc from "fast-check";
import { parseScenario, runScenario, scenarioArb } from "../src/index.ts";

const BATCH = 1_000;
const [command, ...args] = process.argv.slice(2);

function replay(file: string): boolean {
  // pnpm runs this in packages/testkit; paths are relative to where the user is.
  const path = resolve(process.env["INIT_CWD"] ?? process.cwd(), file);
  const parsed = parseScenario(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.ok) {
    console.error(`invalid scenario: ${parsed.error}`);
    return false;
  }
  const { converged, failures, labels } = runScenario(parsed.scenario);
  console.log(converged ? "converged" : `FAILED: ${failures.join()}`);
  console.log(`labels: ${[...labels].join(", ") || "none"}`);
  return converged;
}

function soak(count: number, firstSeed: number): boolean {
  const started = performance.now();
  for (let done = 0; done < count; done += BATCH) {
    const seed = (firstSeed + done / BATCH) | 0;
    const numRuns = Math.min(BATCH, count - done);
    const result = fc.check(
      fc.property(scenarioArb(), (scenario) => runScenario(scenario).converged),
      { seed, numRuns },
    );
    if (result.failed) {
      const scenario = result.counterexample?.[0];
      const failure = scenario === undefined ? "" : runScenario(scenario).failures.join();
      console.error(`FAILED (seed ${seed}): ${failure}\n${JSON.stringify(scenario)}`);
      return false;
    }
    const total = done + numRuns;
    const rate = Math.round(total / ((performance.now() - started) / 1000));
    if (total % 10_000 === 0 || total === count) console.log(`${total} converged (${rate}/s)`);
  }
  return true;
}

const positive = (text: string | undefined, fallback: number): number => {
  const n = text === undefined ? fallback : Number(text);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`expected a positive integer, got "${text}"`);
  return n;
};

let ok: boolean;
if (command === "replay" && args[0] !== undefined) {
  ok = replay(args[0]);
} else if (command === "soak") {
  const seed = positive(args[1], Math.floor(Math.random() * 2 ** 31) + 1);
  console.log(`first seed: ${seed}`);
  ok = soak(positive(args[0], 1_000_000), seed);
} else {
  console.error("usage: pnpm testkit replay <file.json> | pnpm testkit soak [count] [seed]");
  ok = false;
}
process.exitCode = ok ? 0 : 1;
