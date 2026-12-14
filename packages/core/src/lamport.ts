import type { ClientId, Clock, Lamport } from "./types.ts";

/**
 * Lamport value for the next local commit (ADR 0001 §2):
 * `max(maxSeenLamport + 1, floor(now()))`. Convergence never depends on the clock; only
 * which concurrent write wins does.
 */
export function nextLamport(maxSeen: Lamport, now: Clock): Lamport {
  const wall = Math.floor(now());
  const next = maxSeen + 1;
  return Number.isSafeInteger(wall) && wall > next ? wall : next;
}

/** Stamp of a LWW register write. */
export interface LwwStamp {
  readonly lamport: Lamport;
  readonly client: ClientId;
}

/** LWW order: the winner is the max of `(lamport, clientId)`, compared lexicographically. */
export function compareLww(a: LwwStamp, b: LwwStamp): number {
  if (a.lamport !== b.lamport) return a.lamport < b.lamport ? -1 : 1;
  if (a.client !== b.client) return a.client < b.client ? -1 : 1;
  return 0;
}
