import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Resolve workspace packages to their TypeScript sources: no watch-build (ADR 0004 §3).
  resolve: { conditions: ["@converge/source", ...defaultClientConditions] },
  build: { target: "es2022" },
});
