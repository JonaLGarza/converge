import { Absent } from "./absent.ts";
import {
  type Block,
  decodeStateBlocks,
  decodeUpdate,
  encodeStateBlocks,
  encodeUpdate,
  type WireOp,
} from "./codec.ts";
import { defaultNow, defaultRng } from "./defaults.ts";
import { ConvergeDecodeError, ConvergeReentrancyError, ConvergeValueError } from "./errors.ts";
import { asClientId, containerKey, generateClientId, rootId } from "./ids.ts";
import { nextLamport } from "./lamport.ts";
import type { FugueList } from "./list.ts";
import { Changes, isRef, type MapContainer, Store, type StoredValue, sortKeys } from "./store.ts";
import { type Before, Txn } from "./txn.ts";
import type {
  ApplyResult,
  ChangeEvent,
  ClientId,
  Clock,
  ContainerId,
  Delta,
  DocEvents,
  DocOptions,
  ListHandle,
  MapHandle,
  Origin,
  PendingLimits,
  Primitive,
  Rng,
  StateVector,
  TxnOptions,
  TxnResult,
  Value,
} from "./types.ts";
import { assertValidKey, normalizePrimitive, normalizeValue } from "./values.ts";

/** Dependencies needed to load a document from encoded state (ADR 0005 §6). */
export interface LoadDeps {
  readonly rng?: Rng;
  readonly now?: Clock;
}

const DEFAULT_PENDING_LIMITS: PendingLimits = { ops: 100_000, bytes: 16 * 1024 * 1024 };
const LOAD_ID_ATTEMPTS = 16;

/** A Converge document: one replica of the shared state (ADR 0005, ADR 0007). */
export class Doc {
  /** This replica's clientId, generated in memory at load from the injected RNG (ADR 0001 §4). */
  readonly clientId: ClientId;
  /** Injected RNG, used for the clientId and passed to `between()` for z-key suffixes. */
  readonly rng: Rng;
  /** Injected millisecond clock, used only for the Lamport lower bound. */
  readonly now: Clock;

  private readonly store: Store;
  private readonly pendingLimits: PendingLimits;
  private readonly updateListeners: Set<{ readonly fn: DocEvents["update"] }> = new Set();
  private readonly changeListeners: Set<{ readonly fn: DocEvents["change"] }> = new Set();
  private txn: Txn | null = null;
  private emitting = false;
  private versionCount = 0;
  /** Maps reachable from a root; `null` when it has to be recomputed. */
  private live: Set<MapContainer> | null = null;

  constructor(options: DocOptions = {}) {
    this.rng = options.rng ?? defaultRng;
    this.now = options.now ?? defaultNow;
    this.clientId =
      options.clientId === undefined ? generateClientId(this.rng) : asClientId(options.clientId);
    this.pendingLimits = options.pendingLimits ?? DEFAULT_PENDING_LIMITS;
    this.store = new Store();
  }

  /** Monotonic version for `useSyncExternalStore` (ADR 0005 §5). */
  get version(): number {
    return this.versionCount;
  }

  /** A root map by name (implicit, ADR 0001 §5), or a nested map by ID (ADR 0007 §1). */
  getMap(target: string | ContainerId): MapHandle {
    const id = typeof target === "string" ? rootId("map", target) : target;
    if (id.kind !== "map") throw new ConvergeValueError("getMap needs the ID of a map");
    if (id.root) assertValidKey(id.name);
    return new DocMap(this, this.resolveMap(id).id);
  }

  /** Implicit named root list (ADR 0001 §5). */
  getList(name: string): ListHandle {
    assertValidKey(name);
    return new DocList(this, name);
  }

  /**
   * Runs `fn` as one atomic transaction; ops get counters and Lamport at commit (ADR 0005 §3).
   * If `fn` throws, nothing is applied and the error is rethrown.
   */
  transact(fn: () => void, options: TxnOptions = {}): TxnResult {
    this.assertIdle("transact");
    const txn = new Txn(this.store, this.clientId);
    this.txn = txn;
    try {
      fn();
    } finally {
      this.txn = null;
    }
    const start = this.store.next(this.clientId);
    const lamport = nextLamport(this.store.maxLamport, this.now);
    const before = exposeBefore(txn.before());
    const changes = new Changes(txn.createdIds());
    const ops: WireOp[] = [];
    // Checked before the first op, so a commit never stops halfway.
    if (!Number.isSafeInteger(lamport + 2 ** 32)) throw new ConvergeValueError("Lamport clock exhausted");
    txn.commit((op) => {
      this.store.integrate(
        { client: this.clientId, counter: start + ops.length },
        lamport + ops.length,
        op,
        changes,
      );
      ops.push(op);
    });
    const block: Block = { client: this.clientId, start, lamport, ops };
    const update = encodeUpdate(ops.length === 0 ? [] : [block]);
    if (ops.length > 0) this.publish(update, options.origin, true, changes);
    return { opCount: ops.length, update, before };
  }

  /**
   * Integrates a remote update; ops with unmet dependencies are buffered (ADR 0005 §4, ADR 0007 §6-7).
   * Throws `ConvergeDecodeError` on malformed bytes and leaves the document unchanged.
   */
  applyUpdate(bytes: Uint8Array, origin?: Origin): ApplyResult {
    this.assertIdle("applyUpdate");
    const blocks = decodeUpdate(bytes);
    const known = this.store.stateVector();
    const changes = new Changes();
    const integrated = this.store.receive(blocks, changes);
    const overflowed =
      this.store.pendingOps > this.pendingLimits.ops || this.store.pendingBytes > this.pendingLimits.bytes;
    if (overflowed) this.store.clearPending();
    const buffered = this.store.pendingOps;
    if (integrated > 0) {
      const update = this.updateListeners.size > 0 ? this.encodeUpdateFrom(known) : null;
      this.publish(update, origin, false, changes);
    }
    return { integrated, buffered, overflowed };
  }

  /** Subscribes to `update` or `change`; returns an unsubscribe function (ADR 0005 §5). */
  on<E extends keyof DocEvents>(event: E, listener: DocEvents[E]): () => void {
    if (event === "update") return subscribe(this.updateListeners, listener as DocEvents["update"]);
    // Reachability is not tracked while nobody listens.
    this.live ??= this.store.liveMaps();
    return subscribe(this.changeListeners, listener as DocEvents["change"]);
  }

  stateVector(): StateVector {
    return this.store.stateVector();
  }

  /** Aligned blocks the peer with state vector `sv` is missing (ADR 0002 §2). */
  encodeUpdateFrom(sv: StateVector): Uint8Array {
    return encodeUpdate(this.store.blocksFrom(sv));
  }

  /** Canonical state encoding (ADR 0001 §8, ADR 0007 §5). Excludes the pending buffer. */
  encodeState(): Uint8Array {
    return encodeStateBlocks(this.store.blocksFrom(new Map()));
  }

  /** Test-only internal consistency check (ADR 0005 §7). */
  debugCheckInvariants(): void {
    this.store.check(this.pendingLimits);
  }

  /** Loads a document from `encodeState()` bytes with a fresh clientId (ADR 0005 §6). */
  static load(bytes: Uint8Array, deps: LoadDeps = {}): Doc {
    const blocks = decodeStateBlocks(bytes);
    const used = new Set(blocks.map((b) => b.client));
    const rng = deps.rng ?? defaultRng;
    let clientId = generateClientId(rng);
    for (let i = 1; used.has(clientId); i++) {
      if (i === LOAD_ID_ATTEMPTS) throw new ConvergeValueError("rng() keeps returning a used clientId");
      clientId = generateClientId(rng);
    }
    const doc = new Doc({ ...deps, clientId });
    doc.store.receive(blocks, new Changes());
    if (doc.store.pendingOps > 0) throw new ConvergeDecodeError("the state is incomplete");
    return doc;
  }

  // ---- used by the handles ----

  /** @internal */
  mutate(fn: (txn: Txn) => void): void {
    if (this.txn !== null) {
      fn(this.txn);
      return;
    }
    this.transact(() => {
      if (this.txn !== null) fn(this.txn);
    });
  }

  /** @internal */
  resolveMap(id: ContainerId): MapContainer {
    const map =
      this.txn?.createdMap(id) ?? (id.kind === "map" ? this.store.map(id.root ? id.name : id.id) : undefined);
    if (map === undefined) throw new ConvergeValueError(`unknown map ${containerKey(id)}`);
    return map;
  }

  /** @internal */
  readKey(map: MapContainer, key: string): StoredValue | undefined {
    // `null` is a value, so only `undefined` falls through to the committed entry.
    const written = this.txn?.written(map, key);
    const value = written === undefined ? map.entries.get(key)?.value : written;
    return value === Absent ? undefined : value;
  }

  /** @internal */
  visibleKeys(map: MapContainer): string[] {
    const keys = new Set([...map.entries.keys(), ...(this.txn?.writtenKeys(map) ?? [])]);
    return sortKeys([...keys].filter((key) => this.readKey(map, key) !== undefined));
  }

  /** @internal */
  listId(name: string): ContainerId {
    return this.store.rootList(name).id;
  }

  /** @internal */
  readList(name: string): Primitive[] {
    const pending = this.txn?.listValues(name);
    if (pending !== undefined) return pending;
    const values: Primitive[] = [];
    for (const { value } of this.store.rootList(name).nodes()) if (value !== undefined) values.push(value);
    return values;
  }

  // ---- events ----

  private assertIdle(what: string): void {
    if (this.emitting) throw new ConvergeReentrancyError(`${what} was called inside an event listener`);
    if (this.txn !== null) throw new ConvergeReentrancyError(`${what} was called inside a transaction`);
  }

  private publish(update: Uint8Array | null, origin: Origin, local: boolean, changes: Changes): void {
    this.versionCount++;
    const event = this.changeListeners.size > 0 ? this.changeEvent(origin, local, changes) : null;
    if (event === null && changes.refs) this.live = null;

    const calls: (() => void)[] = [];
    if (update !== null) for (const { fn } of this.updateListeners) calls.push(() => fn(update, origin));
    if (event !== null) for (const { fn } of this.changeListeners) calls.push(() => fn(event));
    // Every listener runs even if one throws: the commit already happened.
    const errors: unknown[] = [];
    this.emitting = true;
    for (const call of calls) {
      try {
        call();
      } catch (error) {
        errors.push(error);
      }
    }
    this.emitting = false;
    if (errors.length > 0) throw errors[0];
  }

  private changeEvent(origin: Origin, local: boolean, changes: Changes): ChangeEvent {
    const created: ContainerId[] = [];
    const died: ContainerId[] = [];
    const before = this.live;
    if (before === null || changes.refs) {
      const after = this.store.liveMaps();
      for (const map of after) if (before !== null && !before.has(map)) created.push(map.id);
      for (const map of before ?? []) if (!after.has(map)) died.push(map.id);
      this.live = after;
    }
    const listDeltas = new Map<ContainerId, readonly Delta[]>();
    for (const [list, touched] of changes.lists) {
      const delta = listDelta(list, touched);
      if (delta.length > 0) listDeltas.set(list.id, delta);
    }
    const changed = new Map([...changes.keys].map(([map, keys]) => [map.id, keys]));
    return { origin, local, changed, listDeltas, created, died };
  }
}

class DocMap implements MapHandle {
  readonly id: ContainerId;
  private readonly doc: Doc;

  constructor(doc: Doc, id: ContainerId) {
    this.doc = doc;
    this.id = id;
  }

  get(key: string): Value | undefined {
    const value = this.doc.readKey(this.map(), key);
    return value === undefined ? undefined : expose(value);
  }

  set(key: string, value: Value): void {
    assertValidKey(key);
    const normalized = normalizeValue(value);
    if (isRef(normalized)) {
      this.setRef(key, normalized.ref);
      return;
    }
    const stored = expose(normalized);
    this.doc.mutate((txn) => txn.write(this.map(), key, stored));
  }

  delete(key: string): void {
    assertValidKey(key);
    this.doc.mutate((txn) => txn.write(this.map(), key, Absent));
  }

  createMap(): ContainerId {
    let id: ContainerId | undefined;
    this.doc.mutate((txn) => {
      id = txn.createMap(this.map()).id;
    });
    if (id === undefined) throw new ConvergeValueError("the map was not created");
    return id;
  }

  setRef(key: string, container: ContainerId): void {
    assertValidKey(key);
    if (container.root) throw new ConvergeValueError("a root container cannot be referenced");
    this.doc.mutate((txn) => txn.write(this.map(), key, { ref: this.doc.resolveMap(container).id }));
  }

  keys(): string[] {
    return this.doc.visibleKeys(this.map());
  }

  toJSON(): Record<string, unknown> {
    return toJson(this.doc, this.map(), new Set());
  }

  private map(): MapContainer {
    return this.doc.resolveMap(this.id);
  }
}

class DocList implements ListHandle {
  readonly id: ContainerId;
  private readonly doc: Doc;
  private readonly name: string;

  constructor(doc: Doc, name: string) {
    this.doc = doc;
    this.name = name;
    this.id = doc.listId(name);
  }

  insert(index: number, ...values: Primitive[]): void {
    assertRange(index, 0, this.length);
    const stored = values.map((v) => expose(normalizePrimitive(v)) as Primitive);
    if (stored.length > 0) this.doc.mutate((txn) => txn.insert(this.name, index, stored));
  }

  delete(index: number, count: number): void {
    const length = this.length;
    assertRange(index, 0, length);
    assertRange(count, 0, length - index);
    if (count > 0) this.doc.mutate((txn) => txn.remove(this.name, index, count));
  }

  get(index: number): Primitive | undefined {
    const value = this.doc.readList(this.name)[index];
    return value === undefined ? undefined : (expose(value) as Primitive);
  }

  get length(): number {
    return this.doc.readList(this.name).length;
  }

  toArray(): Primitive[] {
    return this.doc.readList(this.name).map((v) => expose(v) as Primitive);
  }
}

/** Bytes are copied on the way in and out, so callers can never alias the document. */
function expose(value: StoredValue): StoredValue {
  return value instanceof Uint8Array ? value.slice() : value;
}

function exposeBefore(before: Before): TxnResult["before"] {
  for (const values of before.values()) {
    for (const [key, value] of values) if (value !== Absent) values.set(key, expose(value));
  }
  return before;
}

function toJson(doc: Doc, map: MapContainer, path: Set<MapContainer>): Record<string, unknown> {
  path.add(map);
  const entries = doc.visibleKeys(map).map((key): [string, unknown] => {
    const value = doc.readKey(map, key);
    if (value === undefined || !isRef(value)) return [key, value === undefined ? null : expose(value)];
    const child = doc.resolveMap(value.ref);
    return [key, path.has(child) ? null : toJson(doc, child, path)];
  });
  path.delete(map);
  return Object.fromEntries(entries);
}

function assertRange(n: number, min: number, max: number): void {
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConvergeValueError(`expected an integer in [${min}, ${max}], got ${n}`);
  }
}

function subscribe<F>(listeners: Set<{ readonly fn: F }>, fn: F): () => void {
  const entry = { fn };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

/** Delta from the visible list before the changes to the one after them, without a final retain. */
function listDelta(
  list: FugueList,
  touched: { readonly inserted: ReadonlySet<unknown>; readonly deleted: ReadonlySet<unknown> },
): Delta[] {
  const delta: Delta[] = [];
  let retain = 0;
  let inserted: Primitive[] = [];
  let deleted = 0;
  const flush = (): void => {
    if (inserted.length > 0) delta.push({ insert: inserted });
    if (deleted > 0) delta.push({ delete: deleted });
    inserted = [];
    deleted = 0;
  };
  for (const node of list.nodes()) {
    const isNew = touched.inserted.has(node);
    const isGone = !isNew && touched.deleted.has(node);
    if (!isGone && node.value === undefined) continue;
    if (!isNew && !isGone) {
      flush();
      retain++;
      continue;
    }
    if (retain > 0) delta.push({ retain });
    retain = 0;
    if (isGone) deleted++;
    else if (node.value !== undefined) inserted.push(expose(node.value) as Primitive);
  }
  flush();
  return delta;
}
