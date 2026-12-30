import type { OpSpec, Scenario, Step } from "./scenario.ts";

/** Result of validating untrusted scenario JSON (corpus files, replay input). */
export type ParseResult = { ok: true; scenario: Scenario } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const isNat = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isFrac = (x: unknown): x is number => typeof x === "number" && x >= 0 && x < 1;
const isReplica = (x: unknown, n: number): boolean => isNat(x) && x < n;

function validOp(op: unknown): op is OpSpec {
  if (!isObj(op) || !isFrac(op["container"])) return false;
  switch (op["kind"]) {
    case "set":
      return isNat(op["key"]) && "value" in op;
    case "delete":
      return isNat(op["key"]);
    case "createMap":
      return true;
    case "insert":
      return isFrac(op["at"]) && Array.isArray(op["values"]);
    case "listDelete":
      return isFrac(op["at"]) && isNat(op["count"]);
    case "reorder":
      return op["at"] === "tie" || isFrac(op["at"]);
    default:
      return false;
  }
}

function validStep(s: unknown, n: number): s is Step {
  if (!isObj(s)) return false;
  switch (s["t"]) {
    case "local":
      return isReplica(s["r"], n) && Array.isArray(s["txn"]) && s["txn"].every(validOp);
    case "deliver":
    case "dup":
    case "drop":
      return isReplica(s["from"], n) && isReplica(s["to"], n) && isNat(s["pick"]);
    case "partition":
      return (
        Array.isArray(s["groups"]) &&
        s["groups"].every((g) => Array.isArray(g) && g.every((r) => isReplica(r, n)))
      );
    case "heal":
      return true;
    case "sync":
      return isReplica(s["a"], n) && isReplica(s["b"], n);
    case "relay":
    case "reload":
      return isReplica(s["r"], n);
    default:
      return false;
  }
}

/** Validates scenario JSON (format v1, ADR 0006 §1). Never throws. */
export function parseScenario(json: unknown): ParseResult {
  if (!isObj(json)) return { ok: false, error: "scenario must be an object" };
  if (json["v"] !== 1) return { ok: false, error: `unsupported scenario version: ${String(json["v"])}` };
  const n = json["replicas"];
  if (!isNat(n) || n < 1) return { ok: false, error: "replicas must be a positive integer" };
  const order = json["clientIdOrder"];
  if (
    !Array.isArray(order) ||
    order.length !== n ||
    [...order].sort((a, b) => a - b).some((x, i) => x !== i)
  ) {
    return { ok: false, error: "clientIdOrder must be a permutation of 0..replicas-1" };
  }
  const steps = json["steps"];
  if (!Array.isArray(steps)) return { ok: false, error: "steps must be an array" };
  const bad = steps.findIndex((s) => !validStep(s, n));
  if (bad >= 0) return { ok: false, error: `invalid step at index ${bad}` };
  return { ok: true, scenario: json as unknown as Scenario };
}
