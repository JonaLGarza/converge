import fc from "fast-check";
import { asClientId, Doc, type MapHandle, type Primitive } from "../src/index.ts";

export function makeDoc(client: number, now: () => number = () => 0): Doc {
  return new Doc({ clientId: asClientId(client), rng: () => 0.5, now });
}

/** Both replicas send each other what the other one lacks. */
export function sync(a: Doc, b: Doc): void {
  a.applyUpdate(b.encodeUpdateFrom(a.stateVector()));
  b.applyUpdate(a.encodeUpdateFrom(b.stateVector()));
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export const primitiveArb: fc.Arbitrary<Primitive> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.string({ unit: "binary", maxLength: 6 }),
  fc.uint8Array({ maxLength: 4 }),
);

const KEYS = ["a", "b", "c"];

export type Edit =
  | { t: "set"; map: number; key: number; value: Primitive }
  | { t: "del"; map: number; key: number }
  | { t: "create"; map: number }
  | { t: "kill"; pick: number }
  | { t: "ref"; map: number; key: number; to: number }
  | { t: "insert"; at: number; values: Primitive[] }
  | { t: "remove"; at: number; count: number };

const n = fc.nat({ max: 1000 });
export const editArb: fc.Arbitrary<Edit> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant("set" as const), map: n, key: n, value: primitiveArb }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("del" as const), map: n, key: n }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("create" as const), map: n }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("kill" as const), pick: n }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("ref" as const), map: n, key: n, to: n }) },
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("insert" as const),
      at: fc.oneof(fc.constant(0), n),
      values: fc.array(primitiveArb, { minLength: 1, maxLength: 3 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant("remove" as const), at: n, count: fc.integer({ min: 1, max: 3 }) }),
  },
);

/** Every live map: the root first, then the ones reachable through references. */
function liveMaps(doc: Doc): MapHandle[] {
  const root = doc.getMap("shapes");
  const found = [root];
  const seen = new Set<unknown>();
  for (const map of found) {
    for (const key of map.keys()) {
      const value = map.get(key);
      if (typeof value !== "object" || value === null || !("ref" in value) || seen.has(value.ref)) continue;
      seen.add(value.ref);
      found.push(doc.getMap(value.ref));
    }
  }
  return found;
}

/** Applies an edit with its references taken modulo what is live. `dead` keeps handles of old maps. */
export function applyEdit(doc: Doc, edit: Edit, dead: MapHandle[] = []): void {
  const maps = [...liveMaps(doc), ...dead];
  const pick = <T>(items: readonly T[], i: number): T => items[i % items.length] as T;
  const list = doc.getList("points");
  switch (edit.t) {
    case "set":
      pick(maps, edit.map).set(pick(KEYS, edit.key), edit.value);
      return;
    case "del":
      pick(maps, edit.map).delete(pick(KEYS, edit.key));
      return;
    case "create":
      pick(maps, edit.map).createMap();
      return;
    case "kill": {
      const root = doc.getMap("shapes");
      const keys = root.keys().filter((k) => k.startsWith("map:"));
      if (keys.length === 0) return;
      const key = pick(keys, edit.pick);
      const value = root.get(key);
      if (typeof value === "object" && value !== null && "ref" in value) dead.push(doc.getMap(value.ref));
      root.delete(key);
      return;
    }
    case "ref": {
      const target = pick(maps, edit.to);
      if (!target.id.root) pick(maps, edit.map).setRef(pick(KEYS, edit.key), target.id);
      return;
    }
    case "insert":
      list.insert(edit.at % (list.length + 1), ...edit.values);
      return;
    case "remove": {
      if (list.length === 0) return;
      const at = edit.at % list.length;
      list.delete(at, Math.min(edit.count, list.length - at));
      return;
    }
  }
}
