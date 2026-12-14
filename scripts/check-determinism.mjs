#!/usr/bin/env node
// Determinism check for packages/core (ADR 0004 §4, ADR 0005 §8).
// Fails if ambient nondeterminism appears in packages/core/src outside defaults.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(root, "packages/core/src");
const ALLOWED = new Set(["defaults.ts"]);

const BANNED = [
  [/\bMath\.random\b/, "Math.random (inject `rng`)"],
  [/\bDate\.now\b/, "Date.now (inject `now`)"],
  [/\bnew\s+Date\b/, "new Date (inject `now`)"],
  [/\bperformance\b/, "performance (inject `now`)"],
  [/\bcrypto\b/, "crypto (inject `rng`)"],
  [/\bWeakRef\b/, "WeakRef"],
  [/\bFinalizationRegistry\b/, "FinalizationRegistry"],
  [/\b(setTimeout|setInterval|setImmediate|queueMicrotask|requestAnimationFrame)\b/, "timers"],
];

/**
 * Blanks out comments and quoted string contents so prose never trips the check, keeping line
 * numbers. Template literals are deliberately NOT blanked: their `${...}` parts are code, so
 * `${Math.random()}` must still be caught (stricter is safer here).
 */
function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/.*$/gm, "")
    .replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => m[0] + " ".repeat(m.length - 2) + m[0]);
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) yield p;
  }
}

const violations = [];
for (const file of walk(srcDir)) {
  const rel = relative(srcDir, file);
  if (ALLOWED.has(rel)) continue;
  const lines = stripCommentsAndStrings(readFileSync(file, "utf8")).split("\n");
  lines.forEach((line, i) => {
    for (const [re, what] of BANNED) {
      if (re.test(line)) violations.push(`packages/core/src/${rel}:${i + 1}  ${what}`);
    }
  });
}

if (violations.length > 0) {
  console.error("Determinism check failed (ADR 0005 §8). Only defaults.ts may use these:\n");
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log("determinism: packages/core/src is clean");
