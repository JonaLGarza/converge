/**
 * Public types of `@converge/core` (ADR 0001, ADR 0005).
 *
 * Everything in this file is a type: no runtime behaviour lives here.
 */
import type { Absent as AbsentSymbol } from "./absent.ts";

/** Branded integer in `[1, 2^53 - 1]`, generated in memory per document load (ADR 0001 §4). */
export type ClientId = number & { readonly __brand: "ClientId" };

/** Per-client, contiguous, starting at 0 (ADR 0001 §4). */
export type Counter = number;

/** `OpId = (clientId, counter)` (ADR 0001 §4). */
export interface OpId {
  readonly client: ClientId;
  readonly counter: Counter;
}

/** Lamport value assigned at commit: `max(maxSeenLamport + 1, now())` (ADR 0001 §2). */
export type Lamport = number;

export type ContainerKind = "map" | "list";

/**
 * Container identifiers (ADR 0001 §5).
 * - Roots are implicit and named; the kind is part of the ID.
 * - Every other container is identified by the OpId of the op that created it.
 */
export type ContainerId =
  | { readonly root: true; readonly kind: ContainerKind; readonly name: string }
  | { readonly root: false; readonly kind: ContainerKind; readonly id: OpId };

/** Reference to an existing container, stored as a map value (ADR 0001 §5). */
export interface ContainerRef {
  readonly ref: ContainerId;
}

/**
 * Canonical values (ADR 0001 §7): null, boolean, one float64 number type, string, bytes, and
 * container references (maps only). NaN/±Infinity and lone surrogates are rejected; -0 becomes +0.
 */
export type Primitive = null | boolean | number | string | Uint8Array;
export type Value = Primitive | ContainerRef;

/** Marker for "the key had no value" in `TxnResult.before` (runtime value in `absent.ts`). */
export type Absent = typeof AbsentSymbol;

/** Random number generator returning a float in `[0, 1)` (ADR 0005 §1). */
export type Rng = () => number;

/** Millisecond clock (ADR 0005 §1). Used only for the Lamport lower bound. */
export type Clock = () => number;

export interface DocOptions {
  readonly clientId?: ClientId;
  readonly rng?: Rng;
  readonly now?: Clock;
  readonly pendingLimits?: PendingLimits;
}

/** Caps of the buffer for ops with unmet dependencies (ADR 0001 §6, ADR 0007 §7). */
export interface PendingLimits {
  readonly ops: number;
  readonly bytes: number;
}

/** Opaque tag describing who caused a transaction or update (local UI, network, undo, ...). */
export type Origin = unknown;

export interface TxnOptions {
  readonly origin?: Origin;
}

/** Result of `doc.transact` (ADR 0005 §3). */
export interface TxnResult {
  readonly opCount: number;
  readonly update: Uint8Array;
  readonly before: ReadonlyMap<ContainerId, ReadonlyMap<string, Value | Absent>>;
}

/** Result of `doc.applyUpdate` (ADR 0005 §4, ADR 0007 §7). */
export interface ApplyResult {
  /** Ops integrated by this call, previously buffered ones included. */
  readonly integrated: number;
  /** Ops waiting for a dependency after this call. */
  readonly buffered: number;
  /** The buffer passed its cap and was cleared: resync from `stateVector()`. */
  readonly overflowed: boolean;
}

/** List delta in visible-index space (ADR 0005 §5). */
export type Delta =
  { readonly retain: number } | { readonly insert: readonly Primitive[] } | { readonly delete: number };

/** Payload of the `change` event (ADR 0005 §5). */
export interface ChangeEvent {
  readonly origin: Origin;
  readonly local: boolean;
  readonly changed: ReadonlyMap<ContainerId, ReadonlySet<string>>;
  readonly listDeltas: ReadonlyMap<ContainerId, readonly Delta[]>;
  readonly created: readonly ContainerId[];
  readonly died: readonly ContainerId[];
}

export interface DocEvents {
  update: (bytes: Uint8Array, origin: Origin) => void;
  change: (event: ChangeEvent) => void;
}

/** Highest integrated counter + 1 per client (ADR 0002 §2). */
export type StateVector = ReadonlyMap<ClientId, Counter>;

/** Map handle (ADR 0005 §2). */
export interface MapHandle {
  readonly id: ContainerId;
  get(key: string): Value | undefined;
  set(key: string, value: Value): void;
  delete(key: string): void;
  /** Creates a nested map stored under a key equal to its own ID, and returns that ID. */
  createMap(): ContainerId;
  /** Points `key` at an existing container (used by undo to resurrect, ADR 0001 §5). */
  setRef(key: string, container: ContainerId): void;
  keys(): string[];
  toJSON(): Record<string, unknown>;
}

/** List handle (ADR 0005 §2). Phase-1 lists hold primitives only. */
export interface ListHandle {
  readonly id: ContainerId;
  insert(index: number, ...values: Primitive[]): void;
  delete(index: number, count: number): void;
  get(index: number): Primitive | undefined;
  readonly length: number;
  toArray(): Primitive[];
}
