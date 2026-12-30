/**
 * Mutant check (ADR 0006 §7): the 1,000-scenario gate must pass on the real core and fail, because
 * of a scenario, for every mutant. Usage: `pnpm gate:mutants`.
 */
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { MUTANTS } from "../gate/mutants.ts";

const cwd = fileURLToPath(new URL("..", import.meta.url));

function gate(mutant: string | null): Promise<{ code: number | null; output: string }> {
  const { CONVERGE_MUTANT: _, CONVERGE_SHARD: __, ...env } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "vitest", "run", "--config", "vitest.gate.config.ts", "--bail=1"], {
      cwd,
      env: {
        ...env,
        NO_COLOR: "1",
        CONVERGE_SCENARIOS: "1000",
        ...(mutant === null ? {} : { CONVERGE_MUTANT: mutant }),
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

let failed = false;
const queue: (string | null)[] = [null, ...MUTANTS.map((m) => m.id)];

async function worker(): Promise<void> {
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const { code, output } = await gate(id);
    // Only a failing scenario counts: a mutant that does not compile proves nothing.
    const reason = /SCENARIO FAILED: (.*)/.exec(output)?.[1];
    const ok = id === null ? code === 0 : code !== 0 && reason !== undefined;
    if (!ok) failed = true;
    const verdict = id === null ? (ok ? "passes" : "FAILS") : ok ? "caught" : "NOT CAUGHT";
    console.log(`${verdict.padEnd(10)} ${id ?? "(real core)"}${reason === undefined ? "" : `: ${reason}`}`);
    if (!ok) console.log(output);
  }
}

await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
process.exitCode = failed ? 1 : 0;
