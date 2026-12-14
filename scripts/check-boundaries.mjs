#!/usr/bin/env node
// Package boundary check (ADR 0004 §2). Reads every workspace package.json.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Internal packages each package may depend on (any dependency field). */
const ALLOWED_INTERNAL = {
  "@converge/core": [],
  "@converge/protocol": [],
  "@converge/testkit": ["@converge/core"],
  "@converge/canvas": ["@converge/core", "@converge/protocol"],
};

const pkgs = [];
for (const group of ["packages", "apps"]) {
  const dir = join(root, group);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, "package.json");
    if (existsSync(file))
      pkgs.push({ group, path: `${group}/${name}`, json: JSON.parse(readFileSync(file, "utf8")) });
  }
}

const appNames = new Set(pkgs.filter((p) => p.group === "apps").map((p) => p.json.name));
const errors = [];

for (const { group, path, json } of pkgs) {
  const deps = json.dependencies ?? {};
  const all = { ...deps, ...(json.devDependencies ?? {}), ...(json.peerDependencies ?? {}) };
  const internal = Object.keys(all).filter((d) => d.startsWith("@converge/"));

  for (const dep of internal) {
    if (appNames.has(dep)) errors.push(`${path}: depends on app ${dep} (apps are leaves)`);
  }
  if (dep("@converge/testkit", deps) && json.name !== "@converge/testkit") {
    errors.push(`${path}: @converge/testkit must be a devDependency only`);
  }

  if (group === "packages") {
    const allowed = ALLOWED_INTERNAL[json.name];
    if (!allowed) {
      errors.push(
        `${path}: ${json.name} has no boundary rule; add one to scripts/check-boundaries.mjs and an ADR`,
      );
    } else {
      for (const d of internal) {
        if (!allowed.includes(d)) errors.push(`${path}: ${json.name} may not depend on ${d}`);
      }
    }
    const exportKeys = Object.keys(json.exports ?? {});
    if (exportKeys.length !== 1 || exportKeys[0] !== ".") {
      errors.push(`${path}: must export only "." (src/index.ts)`);
    } else if (json.exports["."]["@converge/source"] !== "./src/index.ts") {
      errors.push(`${path}: "." must map the @converge/source condition to ./src/index.ts`);
    }
  }

  if (json.name === "@converge/core" && Object.keys(deps).length > 0) {
    errors.push(`${path}: @converge/core must have zero runtime dependencies`);
  }
}

function dep(name, deps) {
  return Object.hasOwn(deps, name);
}

if (errors.length > 0) {
  console.error("Boundary check failed (ADR 0004 §2):\n");
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
console.log(`boundaries: ${pkgs.length} workspace packages OK`);
