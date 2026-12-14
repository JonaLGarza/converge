import { ConvergeValueError } from "./errors.ts";
import type { ClientId, ContainerId, ContainerKind, OpId, Rng } from "./types.ts";

/** Largest valid clientId: `2^53 - 1` (ADR 0001 §4). */
export const MAX_CLIENT_ID: number = Number.MAX_SAFE_INTEGER;

/** Returns true for an integer in `[1, 2^53 - 1]`. */
export function isClientId(n: number): n is ClientId {
  return Number.isSafeInteger(n) && n >= 1;
}

/** Validates and brands a number as a ClientId. */
export function asClientId(n: number): ClientId {
  if (!isClientId(n)) {
    throw new ConvergeValueError(`clientId must be an integer in [1, 2^53-1], got ${n}`);
  }
  return n;
}

/**
 * Draws a clientId uniformly-ish from `[1, 2^53 - 1]` using the injected RNG (ADR 0001 §4).
 * Deterministic for a deterministic `rng`. Out-of-contract RNG output throws.
 */
export function generateClientId(rng: Rng): ClientId {
  const r = rng();
  if (!(r >= 0 && r < 1)) {
    throw new ConvergeValueError(`rng() must return a number in [0, 1), got ${r}`);
  }
  return asClientId(Math.floor(r * MAX_CLIENT_ID) + 1);
}

/** Total order on OpIds: by clientId, then counter. */
export function compareOpId(a: OpId, b: OpId): number {
  if (a.client !== b.client) return a.client < b.client ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return 0;
}

/** ID of an implicit named root container (ADR 0001 §5). */
export function rootId(kind: ContainerKind, name: string): ContainerId {
  return { root: true, kind, name };
}

/** Stable string key for a ContainerId, usable as a Map key. */
export function containerKey(id: ContainerId): string {
  return id.root ? `root:${id.kind}:${id.name}` : `${id.kind}:${id.id.client}:${id.id.counter}`;
}
