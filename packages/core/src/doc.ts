import { defaultNow, defaultRng } from "./defaults.ts";
import { NotImplementedError } from "./errors.ts";
import { asClientId, generateClientId } from "./ids.ts";
import type {
  ApplyResult,
  ClientId,
  Clock,
  DocEvents,
  DocOptions,
  ListHandle,
  MapHandle,
  Origin,
  Rng,
  StateVector,
  TxnOptions,
  TxnResult,
} from "./types.ts";

/** Dependencies needed to load a document from encoded state (ADR 0005 §6). */
export interface LoadDeps {
  readonly rng?: Rng;
  readonly now?: Clock;
}

/**
 * A Converge document (ADR 0005).
 *
 * Phase 0 status: construction and dependency injection are implemented; every other method is
 * part of the accepted public surface but throws `NotImplementedError` until phase 1.
 */
export class Doc {
  /** This replica's clientId, generated in memory at load from the injected RNG (ADR 0001 §4). */
  readonly clientId: ClientId;
  /** Injected RNG, used for the clientId and fractional-key suffixes. */
  readonly rng: Rng;
  /** Injected millisecond clock, used only for the Lamport lower bound. */
  readonly now: Clock;

  constructor(options: DocOptions = {}) {
    this.rng = options.rng ?? defaultRng;
    this.now = options.now ?? defaultNow;
    this.clientId =
      options.clientId === undefined ? generateClientId(this.rng) : asClientId(options.clientId);
  }

  /** Monotonic version for `useSyncExternalStore` (ADR 0005 §5). */
  get version(): number {
    throw new NotImplementedError("Doc.version", "ADR 0005 §5");
  }

  /** Implicit named root map (ADR 0001 §5). */
  getMap(_name: string): MapHandle {
    throw new NotImplementedError("Doc.getMap", "ADR 0005 §2");
  }

  /** Implicit named root list (ADR 0001 §5). */
  getList(_name: string): ListHandle {
    throw new NotImplementedError("Doc.getList", "ADR 0005 §2");
  }

  /** Runs `fn` as one atomic transaction; ops get counters and Lamport at commit (ADR 0005 §3). */
  transact(_fn: () => void, _options?: TxnOptions): TxnResult {
    throw new NotImplementedError("Doc.transact", "ADR 0005 §3");
  }

  /** Integrates a remote update atomically; unmet dependencies are buffered (ADR 0005 §4). */
  applyUpdate(_bytes: Uint8Array, _origin?: Origin): ApplyResult {
    throw new NotImplementedError("Doc.applyUpdate", "ADR 0005 §4");
  }

  /** Subscribes to `update` or `change`; returns an unsubscribe function (ADR 0005 §5). */
  on<E extends keyof DocEvents>(_event: E, _listener: DocEvents[E]): () => void {
    throw new NotImplementedError("Doc.on", "ADR 0005 §5");
  }

  stateVector(): StateVector {
    throw new NotImplementedError("Doc.stateVector", "ADR 0005 §6");
  }

  /** Aligned blocks the peer with state vector `sv` is missing (ADR 0002 §2). */
  encodeUpdateFrom(_sv: StateVector): Uint8Array {
    throw new NotImplementedError("Doc.encodeUpdateFrom", "ADR 0005 §6");
  }

  /** Canonical state encoding (ADR 0001 §8). */
  encodeState(): Uint8Array {
    throw new NotImplementedError("Doc.encodeState", "ADR 0005 §6");
  }

  /** Test-only internal consistency check (ADR 0005 §7). */
  debugCheckInvariants(): void {
    throw new NotImplementedError("Doc.debugCheckInvariants", "ADR 0005 §7");
  }

  /** Loads a document from `encodeState()` bytes with a fresh clientId (ADR 0005 §6). */
  static load(_bytes: Uint8Array, _deps: LoadDeps = {}): Doc {
    throw new NotImplementedError("Doc.load", "ADR 0005 §6");
  }
}
