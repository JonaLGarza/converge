import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseScenario, runScenario } from "../src/index.ts";

/**
 * Regression corpus replay (ADR 0006 §8): every minimised failure lives in `corpus/` and is
 * replayed on every PR.
 */
const dir = fileURLToPath(new URL("../corpus/", import.meta.url));
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort();

describe("regression corpus", () => {
  it("corpus directory is readable", () => {
    expect(Array.isArray(files)).toBe(true);
  });

  for (const file of files) {
    it(`replays ${file}`, () => {
      const result = parseScenario(JSON.parse(readFileSync(dir + file, "utf8")));
      if (!result.ok) throw new Error(result.error);
      const hint = `pnpm testkit replay packages/testkit/corpus/${file}`;
      expect(runScenario(result.scenario).failures, hint).toEqual([]);
    });
  }
});
