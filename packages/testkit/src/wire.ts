/**
 * Test-side reader of the core's update format (ADR 0007 §4-5), written separately from the core's
 * codec so that the oracles do not inherit its bugs. It trusts its input: the bytes come from a `Doc`.
 */
export interface Id {
  readonly client: number;
  readonly counter: number;
}

export type MapTarget = string | Id;

export type WireOp =
  | { t: "skip" }
  | { t: "insert"; list: string | null; parent: Id | null; side: "L" | "R"; right: Id | null; value: unknown }
  | { t: "remove"; target: Id }
  | { t: "set"; map: MapTarget; key: string; value: unknown }
  | { t: "unset"; map: MapTarget; key: string }
  | { t: "create"; map: MapTarget };

/** What a relay may read: the header. The payload is opaque to it (ADR 0002 §5). */
export interface RawBlock {
  readonly client: number;
  readonly start: number;
  readonly len: number;
  readonly lamport: number;
  readonly payload: Uint8Array;
}

export interface DecodedOp {
  readonly op: WireOp;
  readonly raw: Uint8Array;
}

/** `value` of an insert whose element was already deleted. */
export const DELETED: unique symbol = Symbol("deleted");

class Cursor {
  private readonly bytes: Uint8Array;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get done(): boolean {
    return this.at >= this.bytes.length;
  }

  byte(): number {
    const b = this.bytes[this.at++];
    if (b === undefined) throw new Error("testkit wire reader: unexpected end");
    return b;
  }

  uint(): number {
    let n = 0;
    for (let scale = 1; ; scale *= 128) {
      const b = this.byte();
      n += (b % 128) * scale;
      if (b < 128) return n;
    }
  }

  take(n: number): Uint8Array {
    this.at += n;
    return this.bytes.subarray(this.at - n, this.at);
  }

  text(): string {
    let encoded = "";
    for (const b of this.take(this.uint())) encoded += `%${b.toString(16).padStart(2, "0")}`;
    return decodeURIComponent(encoded);
  }

  id(): Id {
    return { client: this.uint(), counter: this.uint() };
  }

  target(): MapTarget {
    const client = this.uint();
    return client === 0 ? this.text() : { client, counter: this.uint() };
  }

  value(): unknown {
    const tag = this.byte();
    if (tag <= 2) return [null, false, true][tag];
    if (tag === 3) {
      const raw = this.take(8);
      return new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, true);
    }
    if (tag === 4) return this.text();
    throw new Error(`testkit wire reader: value tag ${tag} is not used by scenarios`);
  }

  op(): WireOp {
    const tag = this.byte();
    if (tag === 0) return { t: "skip" };
    if (tag === 1 || tag === 2) {
      const kind = this.byte();
      const list = kind >= 3 ? this.text() : null;
      const parent = kind >= 3 ? null : this.id();
      const right = kind === 2 || kind === 4 ? this.id() : null;
      const value = tag === 1 ? this.value() : DELETED;
      return { t: "insert", list, parent, side: kind === 0 ? "L" : "R", right, value };
    }
    if (tag === 3) return { t: "remove", target: this.id() };
    if (tag === 4) return { t: "set", map: this.target(), key: this.text(), value: this.value() };
    if (tag === 5) return { t: "unset", map: this.target(), key: this.text() };
    if (tag === 6) return { t: "create", map: this.target() };
    throw new Error(`testkit wire reader: unknown op ${tag}`);
  }
}

export function readBlocks(update: Uint8Array): RawBlock[] {
  const c = new Cursor(update);
  const blocks: RawBlock[] = [];
  for (let n = c.uint(); n > 0; n--) {
    const [client, start, len, lamport] = [c.uint(), c.uint(), c.uint(), c.uint()];
    blocks.push({ client, start, len, lamport, payload: c.take(c.uint()) });
  }
  return blocks;
}

export function readOps(block: RawBlock): DecodedOp[] {
  const c = new Cursor(block.payload);
  const ops: DecodedOp[] = [];
  while (!c.done) {
    const from = c.at;
    const op = c.op();
    ops.push({ op, raw: block.payload.subarray(from, c.at) });
  }
  return ops;
}

/** The part of `block` from op `from` up to, not including, op `to`. */
export function sliceBlock(block: RawBlock, from: number, to: number): RawBlock {
  const payload = readOps(block)
    .slice(from, to)
    .flatMap(({ raw }) => [...raw]);
  return {
    client: block.client,
    start: block.start + from,
    len: to - from,
    lamport: block.lamport + from,
    payload: Uint8Array.from(payload),
  };
}

export function writeBlocks(blocks: readonly RawBlock[]): Uint8Array {
  const out: number[] = [];
  const uint = (n: number): void => {
    let rest = n;
    for (; rest >= 128; rest = Math.floor(rest / 128)) out.push((rest % 128) + 128);
    out.push(rest);
  };
  uint(blocks.length);
  for (const b of blocks) {
    for (const n of [b.client, b.start, b.len, b.lamport, b.payload.length]) uint(n);
    for (const byte of b.payload) out.push(byte);
  }
  return Uint8Array.from(out);
}
