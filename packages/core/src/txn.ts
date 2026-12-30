/**
 * Local transaction (ADR 0005 §3, ADR 0007 §9): an overlay over the store that collects writes,
 * coalesces them, and turns into ops only at commit. Dropping the overlay is a full rollback.
 */
import { Absent } from "./absent.ts";
import type { MapTarget, WireOp, WireValue } from "./codec.ts";
import { ConvergeValueError } from "./errors.ts";
import { containerKey } from "./ids.ts";
import type { ListNode } from "./list.ts";
import { isRef, type MapContainer, positionToWire, type Store, type StoredValue } from "./store.ts";
import type { Absent as AbsentType, ClientId, ContainerId, Primitive } from "./types.ts";

interface PendingWrite {
  readonly value: StoredValue | AbsentType;
  /** Written by `createMap`, whose own op already sets the key. */
  readonly create: boolean;
}

/** An element visible when the transaction first touched the list, or one it inserted. */
interface Slot {
  readonly node: ListNode | null;
  /** `undefined` once deleted by this transaction. */
  value: Primitive | undefined;
}

export type Before = Map<ContainerId, Map<string, StoredValue | AbsentType>>;

export class Txn {
  private readonly store: Store;
  private readonly client: ClientId;
  private readonly created: Map<string, { map: MapContainer; parent: MapTarget }> = new Map();
  private readonly writes: Map<MapContainer, Map<string, PendingWrite>> = new Map();
  private readonly lists: Map<string, Slot[]> = new Map();

  constructor(store: Store, client: ClientId) {
    this.store = store;
    this.client = client;
  }

  // ---- maps ----

  createdMap(id: ContainerId): MapContainer | undefined {
    return this.created.get(containerKey(id))?.map;
  }

  /** The IDs handed out by `createMap`, so that events and results use the same objects. */
  createdIds(): ContainerId[] {
    return [...this.created.values()].map(({ map }) => map.id);
  }

  /** `undefined` if this transaction did not write the key. */
  written(map: MapContainer, key: string): StoredValue | AbsentType | undefined {
    return this.writes.get(map)?.get(key)?.value;
  }

  writtenKeys(map: MapContainer): Iterable<string> {
    return this.writes.get(map)?.keys() ?? [];
  }

  write(map: MapContainer, key: string, value: StoredValue | AbsentType, create: boolean = false): void {
    let keys = this.writes.get(map);
    if (keys === undefined) {
      keys = new Map();
      this.writes.set(map, keys);
    }
    // Delete first, so that ops follow the order of the last write to each key.
    keys.delete(key);
    keys.set(key, { value, create });
  }

  createMap(parent: MapContainer): MapContainer {
    // Creations are the first ops of the block, so this counter is final.
    const op = { client: this.client, counter: this.store.next(this.client) + this.created.size };
    const id: ContainerId = { root: false, kind: "map", id: op };
    const map: MapContainer = { id, target: op, entries: new Map() };
    this.created.set(containerKey(id), { map, parent: parent.target });
    this.write(parent, containerKey(id), { ref: id }, true);
    return map;
  }

  // ---- lists ----

  /** The visible elements as this transaction sees them, or undefined if it did not touch the list. */
  listValues(name: string): Primitive[] | undefined {
    const values: Primitive[] = [];
    const slots = this.lists.get(name);
    if (slots === undefined) return undefined;
    for (const { value } of slots) if (value !== undefined) values.push(value);
    return values;
  }

  insert(name: string, index: number, values: readonly Primitive[]): void {
    const slots = this.slots(name);
    // Right after the visible element at `index - 1`, before anything this transaction deleted.
    const at = index === 0 ? 0 : visibleSlot(slots, index - 1) + 1;
    this.lists.set(name, [
      ...slots.slice(0, at),
      ...values.map((value) => ({ node: null, value })),
      ...slots.slice(at),
    ]);
  }

  remove(name: string, index: number, count: number): void {
    const slots = this.slots(name);
    let left = count;
    for (let i = visibleSlot(slots, index); left > 0 && i < slots.length; i++) {
      const slot = slots[i];
      if (slot?.value === undefined) continue;
      slot.value = undefined;
      left--;
    }
  }

  private slots(name: string): Slot[] {
    let slots = this.lists.get(name);
    if (slots === undefined) {
      slots = [];
      for (const node of this.store.rootList(name).nodes()) {
        if (node.value !== undefined) slots.push({ node, value: node.value });
      }
      this.lists.set(name, slots);
    }
    return slots;
  }

  // ---- commit ----

  /** Values this transaction is about to overwrite. Call before `commit`. */
  before(): Before {
    const before: Before = new Map();
    for (const [map, keys] of this.writes) {
      const values = new Map<string, StoredValue | AbsentType>();
      for (const [key, write] of keys) {
        if (this.isNoop(map, key, write)) continue;
        const current = map.entries.get(key);
        values.set(key, current === undefined ? Absent : current.value);
      }
      if (values.size > 0) before.set(map.id, values);
    }
    return before;
  }

  /** Emits the ops in counter order. `emit` must integrate each op before returning. */
  commit(emit: (op: WireOp) => void): void {
    for (const { parent } of this.created.values()) emit({ t: "create", map: parent });
    for (const [map, keys] of this.writes) {
      for (const [key, write] of keys) {
        if (write.create || this.isNoop(map, key, write)) continue;
        if (write.value === Absent) emit({ t: "unset", map: map.target, key });
        else emit({ t: "set", map: map.target, key, value: toWire(write.value) });
      }
    }
    for (const [name, slots] of this.lists) {
      const list = this.store.rootList(name);
      let left = list.start;
      for (const { node, value } of slots) {
        if (node !== null) {
          left = node;
        } else if (value !== undefined) {
          emit({ t: "insert", at: positionToWire({ ...list.positionAfter(left), list }), value });
          left = left.next ?? left;
        }
      }
      for (const { node, value } of slots) {
        if (node?.id && value === undefined) emit({ t: "remove", target: node.id });
      }
    }
  }

  /** Deleting a key that has no value, unless this transaction created a map under it. */
  private isNoop(map: MapContainer, key: string, write: PendingWrite): boolean {
    if (write.value !== Absent || this.created.has(key)) return false;
    const current = map.entries.get(key);
    return current === undefined || current.value === Absent;
  }
}

/** Position in `slots` of the visible element number `index`. */
function visibleSlot(slots: readonly Slot[], index: number): number {
  let seen = 0;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i]?.value === undefined) continue;
    if (seen === index) return i;
    seen++;
  }
  return slots.length;
}

function toWire(value: StoredValue): WireValue {
  if (!isRef(value)) return { prim: value };
  if (value.ref.root) throw new ConvergeValueError("a root container cannot be referenced");
  return { ref: value.ref.id };
}
