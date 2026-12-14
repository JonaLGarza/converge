import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  ssr: { resolve: { conditions: ["@converge/source", ...defaultServerConditions] } },
  resolve: { conditions: ["@converge/source"] },
  test: {
    include: ["gate/**/*.gate.ts"],
    testTimeout: 180_000,
  },
});
