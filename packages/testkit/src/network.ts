import type { NetworkModel } from "./harness.ts";
import type { RawBlock } from "./wire.ts";

/** Queues between every ordered pair of replicas (ADR 0006 §2). */
export function createNetwork(): NetworkModel {
  const queues = new Map<string, Uint8Array[]>();
  let groups: readonly (readonly number[])[] = [];
  const queue = (from: number, to: number): Uint8Array[] => {
    const key = `${from}>${to}`;
    const q = queues.get(key) ?? [];
    queues.set(key, q);
    return q;
  };
  const connected = (from: number, to: number): boolean => {
    if (groups.length === 0) return true;
    return groups.some((g) => g.includes(from) && g.includes(to));
  };
  return {
    send: (from, to, update) => {
      queue(from, to).push(update);
    },
    deliver: (from, to, pick) => {
      const q = queue(from, to);
      return q.length === 0 || !connected(from, to) ? undefined : q.splice(pick % q.length, 1)[0];
    },
    dup: (from, to, pick) => {
      const q = queue(from, to);
      return q.length === 0 || !connected(from, to) ? undefined : q[pick % q.length];
    },
    drop: (from, to, pick) => {
      const q = queue(from, to);
      if (q.length > 0) q.splice(pick % q.length, 1);
    },
    partition: (next) => {
      groups = next;
    },
    heal: () => {
      groups = [];
    },
    pending: () => [...queues.values()].reduce((n, q) => n + q.length, 0),
  };
}

export type IngestResult = { ok: true } | { ok: false; client: number; expected: number };

/** The server's ingest and selection rules (ADR 0002 §6, §9). It reads block headers only. */
export class RelayModel {
  private readonly log: RawBlock[] = [];
  private readonly sv: Map<number, number> = new Map();

  /** All blocks of a batch are taken, or none (NON_CONTIGUOUS). */
  ingest(batch: readonly RawBlock[]): IngestResult {
    const sv = new Map(this.sv);
    const accepted: RawBlock[] = [];
    for (const block of batch) {
      const expected = sv.get(block.client) ?? 0;
      const end = block.start + block.len;
      if (end <= expected) continue;
      if (block.start !== expected) return { ok: false, client: block.client, expected };
      sv.set(block.client, end);
      accepted.push(block);
    }
    for (const [client, counter] of sv) this.sv.set(client, counter);
    this.log.push(...accepted);
    return { ok: true };
  }

  /** Blocks after the cursor, in seq order. The new cursor is `head`. */
  since(seq: number): readonly RawBlock[] {
    return this.log.slice(seq);
  }

  get head(): number {
    return this.log.length;
  }
}
