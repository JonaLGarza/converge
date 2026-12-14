import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Resolve workspace packages to their TypeScript sources: no watch-build (ADR 0004 §3).
  ssr: { resolve: { conditions: ["@converge/source", ...defaultServerConditions] } },
  resolve: { conditions: ["@converge/source"] },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
