import {
  type ApplyResult,
  asClientId,
  between,
  type ContainerId,
  compareZ,
  Doc,
  type MapHandle,
  type Primitive,
  type Rng,
  type ZShape,
} from "@converge/core";
import type { ScenarioOutcome } from "./harness.ts";
import type { CoverageLabel } from "./labels.ts";
import { createNetwork, RelayModel } from "./network.ts";
import { Model } from "./oracle.ts";
import { seededRng } from "./rng.ts";
import type { OpSpec, Scenario, Step } from "./scenario.ts";
import { type RawBlock, readBlocks, sliceBlock, writeBlocks } from "./wire.ts";

/**
 * Scenario runner (ADR 0006 §2, §4). Everything it does follows from the scenario JSON alone:
 *
 * - Replica `clientIdOrder[i]` gets the i-th smallest clientId; a reload keeps that rank.
 * - Even replicas have a clock that advances 3 ms per step. Odd ones have a clock stuck at 0.
 * - Every local transaction is sent to all other replicas. Every third message also repeats the
 *   previous transaction of its sender, re-encoded, so receivers see overlaps.
 * - The maps in the root map are the shapes. Their z-keys get their random suffix from two values only.
 * - Every list element gets a unique value; otherwise two swapped elements could look the same.
 * - Of a replica's relay uploads, the 2nd, 5th, ... is lost on the way and the 3rd, 6th, ... loses its
 *   ack. The replica finds out from the next NON_CONTIGUOUS error and re-encodes.
 */
const ROOT_MAP = "shapes";
const LISTS = ["points", "text"] as const;
const KEYS = ["k0", "k1", "k2"] as const;
const Z_KEY = "z";
const SMALL = 40;
const CLIENT_SPACING = 1_000_000;

interface Replica {
  doc: Doc;
  readonly index: number;
  readonly rank: number;
  /** Its clientIds, this session's last (ADR 0002 §9 `ownClientIds`). */
  readonly ownClients: number[];
  sent: number;
  /** State vector entry of its own client before the last transaction it sent. */
  previousStart: number;
  uploads: number;
  /** What it believes the relay has of its own clients. */
  readonly believed: Map<number, number>;
  cursor: number;
}

/** An ADR 0006 §4 invariant does not hold. */
class InvariantError extends Error {}

function check(ok: boolean, invariant: string): asserts ok {
  if (!ok) throw new InvariantError(invariant);
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const json = (value: unknown): string => JSON.stringify(value);

/** A random suffix is the same three characters throughout, one of two. */
function coarse(rng: Rng): Rng {
  let calls = 0;
  let value = 0;
  return () => {
    if (calls++ % 3 === 0) value = rng() < 0.8 ? 0 : 0.5;
    return value;
  };
}

interface Shape extends ZShape {
  readonly map: MapHandle;
}

/** Two shapes with the same key. Shapes without a key do not count. */
const isTie = (a: Shape | null | undefined, b: Shape | null | undefined): boolean =>
  a?.z !== undefined && a.z !== "" && a.z === b?.z;

/** The shapes a replica shows, bottom to top. One whose key was deleted has "", the bottom. */
function shapesOf(doc: Doc): Shape[] {
  const root = doc.getMap(ROOT_MAP);
  const shapes: Shape[] = [];
  for (const key of root.keys()) {
    const value = root.get(key);
    if (typeof value !== "object" || value === null || !("ref" in value) || value.ref.root) continue;
    const map = doc.getMap(value.ref);
    const z = map.get(Z_KEY);
    shapes.push({ id: value.ref.id, z: typeof z === "string" ? z : "", map });
  }
  return shapes.sort(compareZ);
}

export function runScenario(scenario: Scenario): ScenarioOutcome {
  const run = new Run(scenario);
  try {
    run.all();
    return { converged: true, failures: [], labels: run.labels };
  } catch (error) {
    const failure = error instanceof InvariantError ? error.message : `threw ${String(error)}`;
    return { converged: false, failures: [`${failure} (${run.where})`], labels: run.labels };
  }
}

class Run {
  readonly labels: Set<CoverageLabel> = new Set();
  where = "setup";
  private readonly scenario: Scenario;
  private readonly replicas: Replica[];
  private readonly network = createNetwork();
  private readonly relay = new RelayModel();
  private readonly model = new Model();
  private readonly published: RawBlock[] = [];
  /** Every map created so far, dead ones included. */
  private readonly maps: ContainerId[] = [];
  private checkpoint: Uint8Array | null = null;
  private step = 0;
  private elements = 0;
  /** One of two values, so that concurrent moves into one gap often get the same key. */
  private readonly zRng: Rng = coarse(seededRng(0));

  constructor(scenario: Scenario) {
    this.scenario = scenario;
    this.replicas = scenario.clientIdOrder.map((_, index) => {
      const rank = scenario.clientIdOrder.indexOf(index);
      const client = (rank + 1) * CLIENT_SPACING;
      return {
        doc: new Doc({ clientId: asClientId(client), rng: seededRng(index), now: this.clock(index) }),
        index,
        rank,
        ownClients: [client],
        sent: 0,
        previousStart: 0,
        uploads: 0,
        believed: new Map(),
        cursor: 0,
      };
    });
  }

  private clock(index: number): () => number {
    return index % 2 === 0 ? () => this.step * 3 : () => 0;
  }

  private replica(i: number): Replica {
    const r = this.replicas[i];
    if (r === undefined) throw new Error(`no replica ${i}`);
    return r;
  }

  all(): void {
    const { steps } = this.scenario;
    steps.forEach((step, i) => {
      this.step = i + 1;
      this.where = `step ${i}: ${step.t}`;
      this.execute(step);
      if (steps.length <= SMALL) for (const { doc } of this.replicas) doc.debugCheckInvariants();
    });
    this.where = "quiescence";
    this.quiesce();
    this.where = "final checks";
    this.finalChecks();
    if (this.model.hasConcurrentSameKey()) this.labels.add("concurrentSameKey");
    if (this.model.hasConcurrentSameGap()) this.labels.add("concurrentSameGap");
    if (this.model.hasOpOnDeadContainer()) this.labels.add("opOnDeadContainer");
  }

  private execute(step: Step): void {
    switch (step.t) {
      case "local":
        this.local(this.replica(step.r), step.txn);
        return;
      case "deliver":
      case "dup":
      case "drop": {
        const to = step.to === step.from ? (step.to + 1) % this.replicas.length : step.to;
        const update = this.network[step.t](step.from, to, step.pick);
        if (update !== undefined) this.receive(this.replica(to), update);
        return;
      }
      case "partition":
        this.network.partition(step.groups);
        return;
      case "heal":
        this.network.heal();
        return;
      case "sync":
        this.sync(this.replica(step.a), this.replica(step.b));
        return;
      case "relay":
        this.upload(this.replica(step.r), true);
        this.download(this.replica(step.r));
        return;
      case "reload":
        this.reload(this.replica(step.r));
        return;
    }
  }

  // ---- local transactions ----

  private local(replica: Replica, txn: readonly OpSpec[]): void {
    const { doc } = replica;
    const seen = new Map<number, number>(doc.stateVector());
    const start = seen.get(doc.clientId) ?? 0;
    // Plain-JS copies of what the transaction should leave behind (ADR 0006 §4.8, §4.9).
    const lists = new Map(LISTS.map((name) => [name, doc.getList(name).toArray()]));
    const keys = new Map<string, { map: MapHandle; key: string; value: string | undefined }>();
    const assertVisible = (): void => {
      for (const [name, values] of lists) {
        check(
          json(doc.getList(name).toArray()) === json(values),
          "4.8 a local list edit is not visible as made",
        );
      }
      for (const { map, key, value } of keys.values()) {
        check(json(map.get(key)) === value, "4.9 a local write is not visible at once");
      }
    };
    const { opCount, update } = doc.transact(() => {
      for (const op of txn) this.apply(doc, op, lists, keys);
      assertVisible();
    });
    assertVisible();
    const blocks = readBlocks(update);
    const published = blocks.reduce((n, b) => n + b.len, 0);
    check(blocks.length <= 1 && published === opCount, "4.7 a transaction is not one block with all its ops");
    if (blocks[0] === undefined) return;
    check(blocks[0].start === start, "4.7 a transaction does not start at the next counter");
    this.model.publish(blocks, seen);
    this.published.push(...blocks);

    replica.sent++;
    const repeat = replica.sent % 3 === 0;
    const from = new Map(doc.stateVector()).set(doc.clientId, Math.min(replica.previousStart, start));
    const message = repeat ? doc.encodeUpdateFrom(from) : update;
    replica.previousStart = start;
    for (const { index } of this.replicas) {
      if (index !== replica.index) this.network.send(replica.index, index, message);
    }
  }

  private apply(
    doc: Doc,
    op: OpSpec,
    lists: ReadonlyMap<(typeof LISTS)[number], Primitive[]>,
    keys: Map<string, { map: MapHandle; key: string; value: string | undefined }>,
  ): void {
    if (op.kind === "insert" || op.kind === "listDelete") {
      const name = LISTS[Math.floor(op.container * LISTS.length)] ?? LISTS[0];
      const values = lists.get(name) ?? [];
      if (op.kind === "insert") {
        const at = Math.floor(op.at * (values.length + 1));
        const unique = op.values.map((value) => `${json(value)} #${this.elements++}`);
        doc.getList(name).insert(at, ...unique);
        values.splice(at, 0, ...unique);
      } else if (values.length > 0) {
        const at = Math.floor(op.at * values.length);
        const count = Math.min(op.count, values.length - at);
        doc.getList(name).delete(at, count);
        values.splice(at, count);
      }
      return;
    }
    if (op.kind === "reorder") {
      const shapes = shapesOf(doc);
      const from = Math.floor(op.container * shapes.length);
      const others = shapes.filter((_, i) => i !== from);
      const tie = others.findIndex((s, i) => i > 0 && isTie(others[i - 1], s));
      const to = op.at !== "tie" ? Math.floor(op.at * shapes.length) : tie < 0 ? others.length : tie;
      this.moveShape(doc, shapes, from, to, keys);
      return;
    }
    const map = this.pickMap(doc, op.container);
    const track = (key: string): void => {
      keys.set(`${json(map.id)} ${key}`, { map, key, value: json(map.get(key)) });
    };
    if (op.kind === "createMap") {
      const id = map.createMap();
      this.maps.push(id);
      if (id.root) return;
      track(`map:${id.id.client}:${id.id.counter}`);
      // As on a canvas, a new shape goes to the front.
      const shapes = map.id.root ? shapesOf(doc) : [];
      const created = shapes.findIndex((s) => json(s.id) === json(id.id));
      if (created >= 0) this.moveShape(doc, shapes, created, shapes.length - 1, keys);
      return;
    }
    // Fixed keys first, then the nested maps, so that deletes and writes can kill those.
    const nested = map.keys().filter((key) => key.startsWith("map:"));
    const candidates = [...KEYS, ...nested];
    const key = candidates[op.key % candidates.length] ?? KEYS[0];
    if (op.kind === "set") {
      map.set(key, op.value);
      keys.set(`${json(map.id)} ${key}`, { map, key, value: json(op.value) });
    } else {
      map.delete(key);
      keys.set(`${json(map.id)} ${key}`, { map, key, value: undefined });
    }
  }

  /** Moves one shape between two others and checks that it, and only it, went there (ADR 0006 §4.13). */
  private moveShape(
    doc: Doc,
    order: Shape[],
    from: number,
    to: number,
    keys: Map<string, { map: MapHandle; key: string; value: string | undefined }>,
  ): void {
    const [moved] = order.splice(from, 1);
    if (moved === undefined) return;
    const [prev, next] = [order[to - 1] ?? null, order[to] ?? null];
    if (isTie(prev, next)) this.labels.add("equalZKeys");
    const z = between(prev, next, this.zRng);
    moved.map.set(Z_KEY, z);
    keys.set(`${json(moved.map.id)} ${Z_KEY}`, { map: moved.map, key: Z_KEY, value: json(z) });
    order.splice(to, 0, moved);
    const ids = (shapes: readonly ZShape[]): string => json(shapes.map(({ id }) => id));
    check(ids(shapesOf(doc)) === ids(order), "4.13 a reordered shape is not where it was dropped");
  }

  /** The root map or any map this replica knows, dead ones included. */
  private pickMap(doc: Doc, at: number): MapHandle {
    const sv: ReadonlyMap<number, number> = doc.stateVector();
    const known = this.maps.filter(
      (id) => !id.root && (id.id.client === doc.clientId || id.id.counter < (sv.get(id.id.client) ?? 0)),
    );
    const id = known[Math.floor(at * (known.length + 1)) - 1];
    return doc.getMap(id ?? ROOT_MAP);
  }

  // ---- exchange ----

  private receive(replica: Replica, update: Uint8Array): ApplyResult {
    const sv: ReadonlyMap<number, number> = replica.doc.stateVector();
    for (const { client, start, len } of readBlocks(update)) {
      const known = sv.get(client) ?? 0;
      if (start + len <= known) this.labels.add("duplicateDelivery");
      else if (start < known) this.labels.add("partialOverlapUpdate");
    }
    const result = replica.doc.applyUpdate(update);
    check(!result.overflowed, "4.4 the pending buffer overflowed");
    if (result.buffered > 0) this.labels.add("outOfCausalOrder");
    return result;
  }

  private sync(a: Replica, b: Replica): void {
    if (a === b) return;
    this.receive(a, b.doc.encodeUpdateFrom(a.doc.stateVector()));
    this.receive(b, a.doc.encodeUpdateFrom(b.doc.stateVector()));
  }

  private ownBlocks(replica: Replica, from: ReadonlyMap<number, number>): RawBlock[] {
    return readBlocks(replica.doc.encodeUpdateFrom(new Map()))
      .filter((b) => replica.ownClients.includes(b.client))
      .flatMap((b) => {
        const skip = Math.max(0, (from.get(b.client) ?? 0) - b.start);
        return skip >= b.len ? [] : [skip === 0 ? b : sliceBlock(b, skip, b.len)];
      });
  }

  private upload(replica: Replica, lossy: boolean): void {
    const own = (): void => {
      const sv: ReadonlyMap<number, number> = replica.doc.stateVector();
      for (const c of replica.ownClients) replica.believed.set(c, sv.get(c) ?? 0);
    };
    let batch = this.ownBlocks(replica, replica.believed);
    if (batch.length === 0) return;
    replica.uploads++;
    if (lossy && replica.uploads % 3 === 2) {
      own();
      return;
    }
    // One rejection per client is enough to learn everything the relay has.
    for (let attempt = 0; ; attempt++) {
      check(attempt <= replica.ownClients.length, "4.7 the relay keeps rejecting a replica's own ops");
      const result = this.relay.ingest(batch);
      if (result.ok) break;
      this.labels.add("relayNonContiguous");
      replica.believed.set(result.client, result.expected);
      batch = this.ownBlocks(replica, replica.believed);
    }
    if (!lossy || replica.uploads % 3 !== 0) own();
  }

  private download(replica: Replica): void {
    const blocks = this.relay.since(replica.cursor);
    if (blocks.length > 0) this.receive(replica, writeBlocks(blocks));
    replica.cursor = this.relay.head;
  }

  private reload(replica: Replica): void {
    this.labels.add("reloadMidScenario");
    const state = replica.doc.encodeState();
    this.checkpoint = state;
    const client = (replica.rank + 1) * CLIENT_SPACING + replica.ownClients.length;
    const loaded = Doc.load(state, {
      rng: () => (client - 0.5) / Number.MAX_SAFE_INTEGER,
      now: this.clock(replica.index),
    });
    check(sameBytes(loaded.encodeState(), state), "4.2 encodeState(load(s)) is not s");
    check(loaded.clientId === client, "the reloaded replica did not get the clientId of its rank");
    replica.doc = loaded;
    replica.ownClients.push(client);
    replica.previousStart = 0;
  }

  // ---- the end ----

  private quiesce(): void {
    this.network.heal();
    // Twice, because the first upload may find out that earlier ones were lost.
    for (let round = 0; round < 2; round++) {
      for (const r of this.replicas) {
        // Forget optimistic beliefs: reconnecting returns the relay's own state (ADR 0002 §9).
        r.believed.clear();
        this.upload(r, false);
      }
    }
    for (const r of this.replicas) this.download(r);
    const vectors = (): string => json(this.replicas.map(({ doc }) => [...doc.stateVector()]));
    for (let before = ""; before !== vectors(); ) {
      before = vectors();
      for (const a of this.replicas) for (const b of this.replicas) if (a.index < b.index) this.sync(a, b);
    }
  }

  private finalChecks(): void {
    const [first] = this.replicas;
    if (first === undefined) return;
    const counts = [...this.model.counts].sort(([a], [b]) => a - b);
    const state = first.doc.encodeState();
    const view = (doc: Doc): string => {
      return json([doc.getMap(ROOT_MAP).toJSON(), ...LISTS.map((name) => doc.getList(name).toArray())]);
    };
    // State vectors come first: if they differ, delivery is at fault, not the CRDT.
    for (const { doc } of this.replicas) {
      check(json([...doc.stateVector()]) === json(counts), "4.1 a state vector does not cover every op");
    }
    const expected = this.model.expected(ROOT_MAP, LISTS);
    const expectedView = json([expected.map, ...LISTS.map((name) => expected.lists.get(name))]);
    for (const { doc } of this.replicas) {
      check(sameBytes(doc.encodeState(), state), "4.2 encodeState differs between replicas");
      check(doc.applyUpdate(writeBlocks([])).buffered === 0, "4.4 the pending buffer is not empty");
      doc.debugCheckInvariants();
      check(view(doc) === expectedView, "4.3/4.9/5 the visible document differs from the reference model");
    }

    const fresh = (): Doc => new Doc({ clientId: asClientId(1), rng: () => 0, now: () => 0 });
    const loaded = Doc.load(state, { rng: () => 0, now: () => 0 });
    check(sameBytes(loaded.encodeState(), state), "4.2 encodeState(load(s)) is not s");
    check(view(loaded) === expectedView, "4.3 a loaded document looks different");

    if (this.checkpoint !== null) {
      const resumed = Doc.load(this.checkpoint, { rng: () => 0, now: () => 0 });
      resumed.applyUpdate(first.doc.encodeUpdateFrom(resumed.stateVector()));
      check(sameBytes(resumed.encodeState(), state), "4.5 loading and then updating gives another state");
    }

    const relayed = fresh();
    relayed.applyUpdate(writeBlocks(this.relay.since(0)));
    check(sameBytes(relayed.encodeState(), state), "4.6 the relay's log gives another state");

    // The original transactions, cut in two at arbitrary points, tails first, some of them whole again.
    const shuffled = fresh();
    const heads: Uint8Array[] = [];
    [...this.published].reverse().forEach((block, i) => {
      const cut = (i * 7 + 1) % block.len;
      shuffled.applyUpdate(writeBlocks([sliceBlock(block, cut, block.len)]));
      if (cut > 0) heads.push(writeBlocks([i % 2 === 0 ? block : sliceBlock(block, 0, cut)]));
    });
    for (const head of heads) shuffled.applyUpdate(head);
    check(sameBytes(shuffled.encodeState(), state), "4.6 split and reordered updates give another state");
  }
}
