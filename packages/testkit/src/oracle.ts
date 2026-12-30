import { compareUtf8 } from "@converge/core";
import { type Id, type MapTarget, type RawBlock, readOps, type WireOp } from "./wire.ts";

/**
 * Reference model (ADR 0006 §5). It keeps every op exactly as its author published it, and derives
 * the expected document from the whole set by brute force: naive FugueMax for lists, and a scan for
 * the greatest `(lamport, clientId)` for maps. It shares no code with the core's data structures.
 */
export interface PublishedOp {
  readonly id: Id;
  readonly lamport: number;
  readonly op: WireOp;
  /** What the author had integrated when it wrote the op. */
  readonly seen: ReadonlyMap<number, number>;
}

export const idKey = (id: Id): string => `${id.client}:${id.counter}`;
const targetKey = (map: MapTarget): string => (typeof map === "string" ? `root ${map}` : idKey(map));

interface Item {
  readonly id: Id;
  readonly side: "L" | "R";
  readonly right: string | null;
  readonly left: Item[];
  readonly rightKids: Item[];
}

/**
 * Naive FugueMax order of one list, tombstones included. `ops` must be in causal order.
 * Right siblings are in reverse order of their right origins, then by ID; left siblings by ID.
 */
export function naiveFugueMax(ops: readonly PublishedOp[]): string[] {
  const root: Item = { id: { client: 0, counter: 0 }, side: "R", right: null, left: [], rightKids: [] };
  const items = new Map<string, Item>();
  const traverse = (): string[] => {
    const order: string[] = [];
    const visit = (item: Item): void => {
      item.left.forEach(visit);
      if (item !== root) order.push(idKey(item.id));
      item.rightKids.forEach(visit);
    };
    visit(root);
    return order;
  };
  for (const { id, op } of ops) {
    if (op.t !== "insert") continue;
    const parent = op.parent === null ? root : items.get(idKey(op.parent));
    if (parent === undefined) throw new Error(`oracle: ${idKey(id)} is not in causal order`);
    const right = op.right === null ? null : idKey(op.right);
    const item: Item = { id, side: op.side, right, left: [], rightKids: [] };
    const siblings = op.side === "L" ? parent.left : parent.rightKids;
    siblings.push(item);
    if (siblings.length > 1) {
      const order = op.side === "R" ? traverse() : [];
      const place = (i: Item): number => (i.right === null ? order.length : order.indexOf(i.right));
      siblings.sort(
        (a, b) =>
          (op.side === "R" ? place(b) - place(a) : 0) ||
          a.id.client - b.id.client ||
          a.id.counter - b.id.counter,
      );
    }
    items.set(idKey(id), item);
  }
  return traverse();
}

export interface Expected {
  readonly map: Record<string, unknown>;
  readonly lists: ReadonlyMap<string, readonly unknown[]>;
}

export class Model {
  private readonly ops: Map<string, PublishedOp> = new Map();
  /** Ops published per client. */
  readonly counts: Map<number, number> = new Map();

  publish(blocks: readonly RawBlock[], seen: ReadonlyMap<number, number>): void {
    for (const block of blocks) {
      readOps(block).forEach(({ op }, i) => {
        const id = { client: block.client, counter: block.start + i };
        this.ops.set(idKey(id), { id, lamport: block.lamport + i, op, seen });
        this.counts.set(id.client, (this.counts.get(id.client) ?? 0) + 1);
      });
    }
  }

  /** Every op, in an order compatible with causality. */
  private sorted(): PublishedOp[] {
    return [...this.ops.values()].sort(
      (a, b) => a.lamport - b.lamport || a.id.client - b.id.client || a.id.counter - b.id.counter,
    );
  }

  /** The winning write of each key of each map. Later ops in `sorted()` win. */
  private winners(): Map<string, Map<string, PublishedOp>> {
    const maps = new Map<string, Map<string, PublishedOp>>();
    for (const published of this.sorted()) {
      const key = writtenKey(published);
      if (key === null) continue;
      const map = maps.get(key.map) ?? new Map<string, PublishedOp>();
      map.set(key.key, published);
      maps.set(key.map, map);
    }
    return maps;
  }

  expected(rootMap: string, lists: readonly string[]): Expected {
    const winners = this.winners();
    const render = (map: string): Record<string, unknown> => {
      const entries: [string, unknown][] = [];
      const keys = [...(winners.get(map) ?? [])].sort(([a], [b]) => compareUtf8(a, b));
      for (const [key, { id, op }] of keys) {
        if (op.t === "set") entries.push([key, op.value]);
        else if (op.t === "create") entries.push([key, render(idKey(id))]);
      }
      return Object.fromEntries(entries);
    };

    const inserts = new Map<string, PublishedOp[]>(lists.map((name) => [name, []]));
    const listOf = new Map<string, string>();
    const removed = new Set<string>();
    for (const published of this.sorted()) {
      const { id, op } = published;
      if (op.t === "remove") removed.add(idKey(op.target));
      if (op.t !== "insert") continue;
      const list = op.parent === null ? op.list : listOf.get(idKey(op.parent));
      if (list === null || list === undefined) throw new Error(`oracle: ${idKey(id)} has no list`);
      listOf.set(idKey(id), list);
      inserts.get(list)?.push(published);
    }
    const values = new Map<string, readonly unknown[]>();
    for (const [name, ops] of inserts) {
      const visible = naiveFugueMax(ops).filter((id) => !removed.has(id));
      values.set(
        name,
        visible.map((id) => {
          const op = this.ops.get(id)?.op;
          return op?.t === "insert" ? op.value : undefined;
        }),
      );
    }
    return { map: render(`root ${rootMap}`), lists: values };
  }

  // ---- coverage (ADR 0006 §6) ----

  hasConcurrentSameKey(): boolean {
    return this.hasConcurrentPair((p) => {
      const key = writtenKey(p);
      return key === null ? null : `${key.map} ${key.key}`;
    });
  }

  hasConcurrentSameGap(): boolean {
    return this.hasConcurrentPair(({ op }) => {
      if (op.t !== "insert") return null;
      return `${op.parent === null ? `start of ${op.list}` : idKey(op.parent)} ${op.side}`;
    });
  }

  /** Some op targets a map whose removal its author had made or had not seen. */
  hasOpOnDeadContainer(): boolean {
    const winners = this.winners();
    for (const p of this.ops.values()) {
      const { op } = p;
      if ((op.t !== "set" && op.t !== "unset" && op.t !== "create") || typeof op.map === "string") continue;
      const created = this.ops.get(idKey(op.map));
      const key = created === undefined ? null : writtenKey(created);
      const winner = key === null ? undefined : winners.get(key.map)?.get(key.key);
      if (winner !== undefined && winner.op.t !== "create" && !sees(winner, p)) return true;
    }
    return false;
  }

  private hasConcurrentPair(group: (p: PublishedOp) => string | null): boolean {
    const groups = new Map<string, PublishedOp[]>();
    for (const p of this.ops.values()) {
      const key = group(p);
      if (key === null) continue;
      const others = groups.get(key) ?? [];
      if (others.some((o) => o.id.client !== p.id.client && !sees(o, p) && !sees(p, o))) return true;
      others.push(p);
      groups.set(key, others);
    }
    return false;
  }
}

/** Whether the author of `a` had integrated `b`, or wrote it earlier. */
function sees(a: PublishedOp, b: PublishedOp): boolean {
  if (a.id.client === b.id.client) return b.id.counter < a.id.counter;
  return b.id.counter < (a.seen.get(b.id.client) ?? 0);
}

function writtenKey({ id, op }: PublishedOp): { map: string; key: string } | null {
  if (op.t === "set" || op.t === "unset") return { map: targetKey(op.map), key: op.key };
  // A map is created under the key equal to its own ID (ADR 0001 §5).
  if (op.t === "create") return { map: targetKey(op.map), key: `map:${idKey(id)}` };
  return null;
}
