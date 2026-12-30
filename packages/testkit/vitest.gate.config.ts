import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";
import { mutantPlugin } from "./gate/mutants.ts";

export default defineConfig({
  plugins: mutantPlugin(process.env["CONVERGE_MUTANT"]),
  ssr: { resolve: { conditions: ["@converge/source", ...defaultServerConditions] } },
  resolve: { conditions: ["@converge/source"] },
  test: {
    include: ["gate/**/*.gate.ts"],
    testTimeout: 180_000,
    // The on-disk module cache does not know about mutants: it would run one build's core in another.
    fsModuleCache: false,
  },
});
