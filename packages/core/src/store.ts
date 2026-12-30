/**
 * Integrated state of a replica: op records per client, LWW maps, lists and the pending buffer.
 * Everything here is a function of the set of integrated ops, never of their arrival order.
 */
import { Absent } from "./absent.ts";
import {
  type Block,
  dependencies,
  type InsertPosition,
  type MapTarget,
  SKIP,
  type WireOp,
  type WireValue,
} from "./codec.ts";
import { ConvergeError } from "./errors.ts";
import { compareOpId, containerKey, rootId } from "./ids.ts";
import { compareLww, type LwwStamp } from "./lamport.ts";
import { compareSiblings, FugueList, type ListNode } from "./list.ts";
import type {
  Absent as AbsentType,
  ClientId,
  ContainerId,
  ContainerRef,
  Counter,
  Lamport,
  OpId,
  Primitive,
  StateVector,
} from "./types.ts";
import { compareUtf8 } from "./values.ts";

export type StoredValue = Primitive | ContainerRef;

export interface MapEntry extends LwwStamp {
  readonly counter: Counter;
  readonly value: StoredValue | AbsentType;
}

export interface MapContainer {
  /** One object per container, so it can be used as a `Map` key in events and results. */
  readonly id: ContainerId;
  readonly target: MapTarget;
  readonly entries: Map<string, MapEntry>;
}

/** What is kept of an op (ADR 0007 §4). `null` is a superseded op. */
type OpRecord =
  | { readonly t: "node"; readonly node: ListNode }
  | { readonly t: "remove"; readonly node: ListNode }
  | { readonly t: "entry"; readonly map: MapContainer; readonly key: string }
  | { readonly t: "create"; readonly parent: MapTarget; readonly map: MapContainer }
  | null;

/** Maximal range where counter and Lamport both grow by one. */
interface Run {
  readonly start: Counter;
  readonly lamport: Lamport;
  len: number;
}

interface ClientLog {
  readonly records: OpRecord[];
  readonly runs: Run[];
}

interface PendingOp {
  readonly op: WireOp;
  readonly lamport: Lamport;
  readonly size: number;
}

/** What one transaction or update changed; the input of the `change` event. */
export class Changes {
  readonly keys: Map<MapContainer, Set<string>> = new Map();
  readonly lists: Map<FugueList, { inserted: Set<ListNode>; deleted: Set<ListNode> }> = new Map();
  /** A reference appeared or disappeared, so reachability may have changed. */
  refs = false;
  private readonly ids: Map<string, ContainerId>;

  constructor(ids: readonly ContainerId[] = []) {
    this.ids = new Map(ids.map((id) => [containerKey(id), id]));
  }

  /** The ID object already handed out for this map, if there is one. */
  intern(id: ContainerId): ContainerId {
    return this.ids.get(containerKey(id)) ?? id;
  }

  key(map: MapContainer, key: string): void {
    const keys = this.keys.get(map);
    if (keys === undefined) this.keys.set(map, new Set([key]));
    else keys.add(key);
  }

  list(list: FugueList): { inserted: Set<ListNode>; deleted: Set<ListNode> } {
    let c = this.lists.get(list);
    if (c === undefined) {
      c = { inserted: new Set(), deleted: new Set() };
      this.lists.set(list, c);
    }
    return c;
  }
}

export function isRef(value: unknown): value is ContainerRef {
  return typeof value === "object" && value !== null && "ref" in value;
}

export class Store {
  private readonly clients: Map<ClientId, ClientLog> = new Map();
  private readonly rootMaps: Map<string, MapContainer> = new Map();
  private readonly rootLists: Map<string, FugueList> = new Map();
  private readonly pending: Map<ClientId, Map<Counter, PendingOp>> = new Map();
  pendingOps = 0;
  pendingBytes = 0;
  maxLamport: Lamport = 0;

  // ---- lookup ----

  next(client: ClientId): Counter {
    return this.clients.get(client)?.records.length ?? 0;
  }

  has(id: OpId): boolean {
    return id.counter < this.next(id.client);
  }

  private record(id: OpId): OpRecord {
    return this.clients.get(id.client)?.records[id.counter] ?? null;
  }

  rootMap(name: string): MapContainer {
    let map = this.rootMaps.get(name);
    if (map === undefined) {
      map = { id: rootId("map", name), target: name, entries: new Map() };
      this.rootMaps.set(name, map);
    }
    return map;
  }

  rootList(name: string): FugueList {
    let list = this.rootLists.get(name);
    if (list === undefined) {
      list = new FugueList(name);
      this.rootLists.set(name, list);
    }
    return list;
  }

  /** The map with this target, or undefined if no integrated op created it. */
  map(target: MapTarget): MapContainer | undefined {
    if (typeof target === "string") return this.rootMap(target);
    const record = this.record(target);
    return record?.t === "create" ? record.map : undefined;
  }

  private node(id: OpId): ListNode | undefined {
    const record = this.record(id);
    return record?.t === "node" ? record.node : undefined;
  }

  stateVector(): Map<ClientId, Counter> {
    return new Map(this.sortedClients().map(([client, log]) => [client, log.records.length]));
  }

  private sortedClients(): [ClientId, ClientLog][] {
    return [...this.clients].sort(([a], [b]) => a - b);
  }

  /** Created maps reachable from a root through visible references, sorted by ID. */
  liveMaps(): Set<MapContainer> {
    const seen = new Set<MapContainer>();
    const queue = [...this.rootMaps.values()];
    for (let map = queue.pop(); map !== undefined; map = queue.pop()) {
      for (const { value } of map.entries.values()) {
        const child = isRef(value) && !value.ref.root ? this.map(value.ref.id) : undefined;
        if (child === undefined || seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
      }
    }
    return new Set([...seen].sort(compareCreated));
  }

  // ---- integration ----

  /** Buffers the unknown ops of `blocks`, then integrates all that are ready. Returns how many. */
  receive(blocks: readonly Block[], changes: Changes): number {
    for (const b of blocks) {
      const known = this.next(b.client);
      let queue = this.pending.get(b.client);
      for (let i = Math.max(0, known - b.start); i < b.ops.length; i++) {
        const op = b.ops[i];
        if (op === undefined || queue?.has(b.start + i)) continue;
        if (queue === undefined) {
          queue = new Map();
          this.pending.set(b.client, queue);
        }
        const size = b.sizes?.[i] ?? 0;
        queue.set(b.start + i, { op, lamport: b.lamport + i, size });
        this.pendingOps++;
        this.pendingBytes += size;
      }
    }
    return this.drain(changes);
  }

  private drain(changes: Changes): number {
    let integrated = 0;
    let progress = true;
    while (progress) {
      progress = false;
      // The iteration order only affects when an op is integrated, never the result.
      for (const [client, queue] of this.pending) {
        for (;;) {
          const counter = this.next(client);
          const p = queue.get(counter);
          if (p === undefined || !dependencies(p.op).every((d) => this.has(d))) break;
          queue.delete(counter);
          this.pendingOps--;
          this.pendingBytes -= p.size;
          this.integrate({ client, counter }, p.lamport, p.op, changes);
          integrated++;
          progress = true;
        }
        if (queue.size === 0) this.pending.delete(client);
      }
    }
    return integrated;
  }

  clearPending(): void {
    this.pending.clear();
    this.pendingOps = 0;
    this.pendingBytes = 0;
  }

  /** Integrates one op whose dependencies are met and whose counter is the client's next one. */
  integrate(id: OpId, lamport: Lamport, op: WireOp, changes: Changes): void {
    let log = this.clients.get(id.client);
    if (log === undefined) {
      log = { records: [], runs: [] };
      this.clients.set(id.client, log);
    }
    const run = log.runs.at(-1);
    if (run !== undefined && run.lamport + run.len === lamport) run.len++;
    else log.runs.push({ start: id.counter, lamport, len: 1 });
    this.maxLamport = Math.max(this.maxLamport, lamport);

    log.records.push(null);
    const record = this.apply(id, lamport, op, changes);
    if (record !== null) log.records[id.counter] = record;
  }

  private apply(id: OpId, lamport: Lamport, op: WireOp, changes: Changes): OpRecord {
    switch (op.t) {
      case "skip":
        return null;
      case "insert":
        return this.applyInsert(id, op.at, op.value, changes);
      case "remove": {
        const node = this.node(op.target);
        if (node === undefined) return null;
        if (node.list.remove(node)) changes.list(node.list).deleted.add(node);
        if (node.deletedBy !== null) {
          if (compareOpId(node.deletedBy, id) < 0) return null;
          this.supersede(node.deletedBy);
        }
        node.deletedBy = id;
        return { t: "remove", node };
      }
      case "set":
      case "unset": {
        const map = this.map(op.map);
        const value = op.t === "unset" ? Absent : this.resolve(op.value);
        if (map === undefined || value === undefined) return null;
        const wins = this.write(map, op.key, { ...id, lamport, value }, changes);
        return wins ? { t: "entry", map, key: op.key } : null;
      }
      case "create": {
        const cid = changes.intern({ root: false, kind: "map", id });
        const created: MapContainer = { id: cid, target: id, entries: new Map() };
        const parent = this.map(op.map);
        // Kept even if it loses the race for its key or has no parent: dead maps still get ops.
        if (parent !== undefined) {
          this.write(parent, containerKey(cid), { ...id, lamport, value: { ref: cid } }, changes);
        }
        return { t: "create", parent: op.map, map: created };
      }
    }
  }

  private applyInsert(
    id: OpId,
    at: InsertPosition,
    value: Primitive | undefined,
    changes: Changes,
  ): OpRecord {
    const parent = at.parent === null ? this.rootList(at.list).start : this.node(at.parent);
    if (parent === undefined) return null;
    let right: ListNode | null = null;
    if (at.side === "R" && at.right !== null) {
      const node = this.node(at.right);
      if (node === undefined || node.list !== parent.list) return null;
      right = node;
    }
    const node = parent.list.insert(id, { parent, side: at.side, right }, value);
    if (value !== undefined) changes.list(parent.list).inserted.add(node);
    return { t: "node", node };
  }

  private resolve(value: WireValue): StoredValue | undefined {
    if (!("ref" in value)) return value.prim;
    const map = this.map(value.ref);
    return map === undefined ? undefined : { ref: map.id };
  }

  /** LWW write (ADR 0001 §2). Returns whether it won. */
  private write(map: MapContainer, key: string, entry: MapEntry, changes: Changes): boolean {
    const current = map.entries.get(key);
    if (current !== undefined) {
      // Equal stamps can only come from one client, whose ops always arrive in counter order.
      if (compareLww(entry, current) < 0) return false;
      this.supersede(current);
    }
    map.entries.set(key, entry);
    changes.key(map, key);
    if (isRef(entry.value) || isRef(current?.value)) changes.refs = true;
    return true;
  }

  private supersede(id: OpId): void {
    const log = this.clients.get(id.client);
    if (log !== undefined && log.records[id.counter]?.t !== "create") log.records[id.counter] = null;
  }

  // ---- encoding ----

  /** Canonical blocks with everything a replica at `sv` is missing, aligned to `sv` (ADR 0002 §2). */
  blocksFrom(sv: StateVector): Block[] {
    const blocks: Block[] = [];
    for (const [client, log] of this.sortedClients()) {
      const from = sv.get(client) ?? 0;
      for (const run of log.runs) {
        const start = Math.max(from, run.start);
        const end = run.start + run.len;
        if (start >= end) continue;
        const ops = log.records
          .slice(start, end)
          .map((r, i) => this.toWire({ client, counter: start + i }, r));
        blocks.push({ client, start, lamport: run.lamport + (start - run.start), ops });
      }
    }
    return blocks;
  }

  private toWire(id: OpId, record: OpRecord): WireOp {
    switch (record?.t) {
      case undefined:
        return SKIP;
      case "node":
        return { t: "insert", at: positionToWire(record.node), value: record.node.value };
      case "remove":
        return { t: "remove", target: nodeId(record.node) };
      case "create":
        return { t: "create", map: record.parent };
      case "entry": {
        const { map, key } = record;
        const value = map.entries.get(key)?.value;
        if (value === undefined) throw new ConvergeError(`no entry for op ${id.client}:${id.counter}`);
        if (value === Absent) return { t: "unset", map: map.target, key };
        if (!isRef(value)) return { t: "set", map: map.target, key, value: { prim: value } };
        if (value.ref.root) throw new ConvergeError("a root container was stored as a reference");
        return { t: "set", map: map.target, key, value: { ref: value.ref.id } };
      }
    }
  }

  // ---- checks ----

  /** Throws if internal links or caches are inconsistent (ADR 0005 §7). */
  check(limits: { readonly ops: number; readonly bytes: number }): void {
    const fail = (what: string): never => {
      throw new ConvergeError(`invariant violated: ${what}`);
    };
    for (const [client, log] of this.clients) {
      let counter = 0;
      let previous: Run | undefined;
      for (const run of log.runs) {
        if (run.start !== counter || run.len < 1) fail(`counters of client ${client} are not contiguous`);
        if (previous !== undefined && previous.lamport + previous.len === run.lamport) {
          fail(`runs of client ${client} are not maximal`);
        }
        counter += run.len;
        previous = run;
      }
      if (counter !== log.records.length) fail(`runs of client ${client} do not match its ops`);
      log.records.forEach((record, at) => {
        const id = { client, counter: at };
        if (record?.t === "entry") {
          const winner = record.map.entries.get(record.key);
          if (winner === undefined || compareOpId(winner, id) !== 0)
            fail("a kept map write is not the winner");
        } else if (record?.t === "remove") {
          const by = record.node.deletedBy;
          if (by === null || compareOpId(by, id) !== 0) fail("a kept delete is not the lowest one");
          if (record.node.value !== undefined) fail("a deleted element still has content");
        } else if (record?.t === "node" && compareOpId(nodeId(record.node), id) !== 0) {
          fail("a list element has the wrong ID");
        }
      });
    }
    const maps = [...this.rootMaps.values()];
    for (const log of this.clients.values()) {
      for (const r of log.records) if (r?.t === "create") maps.push(r.map);
    }
    for (const map of maps) {
      for (const [key, entry] of map.entries) {
        const record = this.record(entry);
        if (record?.t === "create") {
          if (containerKey(record.map.id) !== key) fail("a map was created under the wrong key");
        } else if (record?.t !== "entry" || record.map !== map || record.key !== key) {
          fail(`the winner of key ${JSON.stringify(key)} was not kept`);
        }
      }
    }
    for (const list of this.rootLists.values()) {
      const order: ListNode[] = [];
      const stack: { node: ListNode; expanded: boolean }[] = [{ node: list.start, expanded: false }];
      for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
        const { node, expanded } = top;
        if (expanded) {
          order.push(node);
          continue;
        }
        for (const [side, kids] of [
          ["L", node.leftKids],
          ["R", node.rightKids],
        ] as const) {
          kids.forEach((kid, i) => {
            const before = kids[i - 1];
            if (kid.parent !== node || kid.side !== side) fail("a list element has the wrong parent");
            if (before !== undefined && compareSiblings(before, kid) >= 0) fail("list siblings are unsorted");
          });
        }
        for (const kid of [...node.rightKids].reverse()) stack.push({ node: kid, expanded: false });
        stack.push({ node, expanded: true });
        for (const kid of [...node.leftKids].reverse()) stack.push({ node: kid, expanded: false });
      }
      let visible = 0;
      let linked: ListNode | null = list.start;
      for (const node of order) {
        if (node !== linked) fail("list links do not match the tree");
        if (node.next !== null && node.next.prev !== node) fail("list links are not symmetric");
        if (node.value !== undefined) visible++;
        linked = node.next;
      }
      if (linked !== null) fail("the list has elements outside the tree");
      if (visible !== list.visible) fail("the visible count of a list is wrong");
    }
    let ops = 0;
    let bytes = 0;
    for (const [client, queue] of this.pending) {
      for (const [counter, p] of queue) {
        if (counter < this.next(client)) fail("the buffer holds an integrated op");
        ops++;
        bytes += p.size;
      }
    }
    if (ops !== this.pendingOps || bytes !== this.pendingBytes) fail("the buffer totals are wrong");
    if (ops > limits.ops || bytes > limits.bytes) fail("the buffer is over its cap");
  }
}

function compareCreated(a: MapContainer, b: MapContainer): number {
  if (typeof a.target === "string" || typeof b.target === "string") return 0;
  return compareOpId(a.target, b.target);
}

function nodeId(node: ListNode): OpId {
  if (node.id === null) throw new ConvergeError("the list start has no ID");
  return node.id;
}

export function positionToWire(node: Pick<ListNode, "parent" | "side" | "right" | "list">): InsertPosition {
  const parent = node.parent ?? node.list.start;
  if (node.side === "L") return { side: "L", parent: nodeId(parent) };
  const right = node.right === null ? null : nodeId(node.right);
  if (parent.id === null) return { side: "R", parent: null, list: node.list.name, right };
  return { side: "R", parent: parent.id, right };
}

/** Visible keys in canonical (UTF-8) order. */
export function sortKeys(keys: Iterable<string>): string[] {
  return [...keys].sort(compareUtf8);
}
