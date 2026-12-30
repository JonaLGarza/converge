/**
 * Binary format of updates and state (ADR 0002 §1-2, §10; ADR 0007 §4-5).
 *
 *   update = blockCount block*
 *   block  = client startCounter opCount lamportStart payloadLength op*
 *   state  = "CV" 0x01 update
 *
 * Integers are minimal unsigned LEB128 up to 2^53-1. Decoding is total: it returns a value or
 * throws ConvergeDecodeError, and never allocates more than the input can describe.
 */
import { ConvergeDecodeError } from "./errors.ts";
import { isClientId } from "./ids.ts";
import type { ClientId, Counter, Lamport, OpId, Primitive } from "./types.ts";

/** A map: the name of a root, or the ID of the op that created it. */
export type MapTarget = string | OpId;

/** Map value on the wire: a primitive, or a reference to a created map. */
export type WireValue = { readonly prim: Primitive } | { readonly ref: OpId };

/** Where a list element hangs in the FugueMax tree. `parent: null` is the start of a root list. */
export type InsertPosition =
  | { readonly side: "L"; readonly parent: OpId }
  | { readonly side: "R"; readonly parent: OpId; readonly right: OpId | null }
  | { readonly side: "R"; readonly parent: null; readonly list: string; readonly right: OpId | null };

export type WireOp =
  | { readonly t: "skip" }
  /** `value: undefined` means the element is already deleted and its content was dropped. */
  | { readonly t: "insert"; readonly at: InsertPosition; readonly value: Primitive | undefined }
  | { readonly t: "remove"; readonly target: OpId }
  | { readonly t: "set"; readonly map: MapTarget; readonly key: string; readonly value: WireValue }
  | { readonly t: "unset"; readonly map: MapTarget; readonly key: string }
  | { readonly t: "create"; readonly map: MapTarget };

export interface Block {
  readonly client: ClientId;
  readonly start: Counter;
  readonly lamport: Lamport;
  readonly ops: readonly WireOp[];
  /** Encoded size of each op, for the pending-buffer byte cap. Filled in by the decoder. */
  readonly sizes?: readonly number[];
}

export const SKIP: WireOp = { t: "skip" };

const OP_SKIP = 0;
const OP_INSERT = 1;
const OP_INSERT_DELETED = 2;
const OP_REMOVE = 3;
const OP_SET = 4;
const OP_UNSET = 5;
const OP_CREATE = 6;

const POS_LEFT = 0;
const POS_RIGHT_TO_END = 1;
const POS_RIGHT = 2;
const POS_ROOT_TO_END = 3;
const POS_ROOT = 4;

const VAL_NULL = 0;
const VAL_FALSE = 1;
const VAL_TRUE = 2;
const VAL_NUMBER = 3;
const VAL_STRING = 4;
const VAL_BYTES = 5;
const VAL_REF = 6;

const STATE_HEADER = [0x43, 0x56, 0x01] as const;

class Writer {
  private buf: Uint8Array = new Uint8Array(64);
  private pos = 0;

  private reserve(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    const grown = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  byte(b: number): void {
    this.reserve(1);
    this.buf[this.pos++] = b;
  }

  uint(n: number): void {
    let rest = n;
    while (rest >= 0x80) {
      this.byte((rest % 0x80) + 0x80);
      rest = Math.floor(rest / 0x80);
    }
    this.byte(rest);
  }

  float(n: number): void {
    this.reserve(8);
    new DataView(this.buf.buffer).setFloat64(this.pos, n, true);
    this.pos += 8;
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  bytes(bytes: Uint8Array): void {
    this.uint(bytes.length);
    this.raw(bytes);
  }

  string(s: string): void {
    this.bytes(encodeUtf8(s));
  }

  opId(id: OpId): void {
    this.uint(id.client);
    this.uint(id.counter);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class Reader {
  private readonly buf: Uint8Array;
  pos: number;
  readonly end: number;

  constructor(buf: Uint8Array, pos: number = 0, end: number = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  get remaining(): number {
    return this.end - this.pos;
  }

  byte(): number {
    const b = this.pos < this.end ? this.buf[this.pos] : undefined;
    if (b === undefined) throw new ConvergeDecodeError("unexpected end of input");
    this.pos++;
    return b;
  }

  uint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if (b < 0x80) {
        if (b === 0 && i > 0) throw new ConvergeDecodeError("varint is not minimal");
        if (!Number.isSafeInteger(value)) throw new ConvergeDecodeError("integer above 2^53-1");
        return value;
      }
      scale *= 0x80;
    }
    throw new ConvergeDecodeError("varint is too long");
  }

  float(): number {
    const at = this.pos;
    this.skip(8);
    const n = new DataView(this.buf.buffer, this.buf.byteOffset + at, 8).getFloat64(0, true);
    if (!Number.isFinite(n) || Object.is(n, -0)) throw new ConvergeDecodeError("number is not canonical");
    return n;
  }

  private skip(n: number): void {
    if (n > this.remaining) throw new ConvergeDecodeError("length exceeds input");
    this.pos += n;
  }

  /** Reads a length that must fit in the remaining input. */
  length(): number {
    const n = this.uint();
    if (n > this.remaining) throw new ConvergeDecodeError("length exceeds input");
    return n;
  }

  bytes(): Uint8Array {
    const n = this.length();
    const at = this.pos;
    this.skip(n);
    return this.buf.slice(at, at + n);
  }

  string(): string {
    const n = this.length();
    const at = this.pos;
    this.skip(n);
    return decodeUtf8(this.buf, at, at + n);
  }

  client(): ClientId {
    const n = this.uint();
    if (!isClientId(n)) throw new ConvergeDecodeError("clientId is out of range");
    return n;
  }

  opId(): OpId {
    return { client: this.client(), counter: this.uint() };
  }

  sub(n: number): Reader {
    const at = this.pos;
    this.skip(n);
    return new Reader(this.buf, at, at + n);
  }
}

function encodeUtf8(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 3);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i) ?? 0;
    if (c < 0x80) {
      out[n++] = c;
    } else if (c < 0x800) {
      out[n++] = 0xc0 | (c >> 6);
      out[n++] = 0x80 | (c & 0x3f);
    } else if (c < 0x10000) {
      out[n++] = 0xe0 | (c >> 12);
      out[n++] = 0x80 | ((c >> 6) & 0x3f);
      out[n++] = 0x80 | (c & 0x3f);
    } else {
      i++;
      out[n++] = 0xf0 | (c >> 18);
      out[n++] = 0x80 | ((c >> 12) & 0x3f);
      out[n++] = 0x80 | ((c >> 6) & 0x3f);
      out[n++] = 0x80 | (c & 0x3f);
    }
  }
  return out.subarray(0, n);
}

function decodeUtf8(buf: Uint8Array, from: number, to: number): string {
  let out = "";
  let i = from;
  while (i < to) {
    const lead = buf[i++] ?? 0;
    if (lead < 0x80) {
      out += String.fromCharCode(lead);
      continue;
    }
    const extra = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : 1;
    if (lead < 0xc2 || lead > 0xf4 || i + extra > to) throw new ConvergeDecodeError("invalid UTF-8");
    let c = lead & (0x3f >> extra);
    for (let k = 0; k < extra; k++) {
      const b = buf[i++] ?? 0;
      if ((b & 0xc0) !== 0x80) throw new ConvergeDecodeError("invalid UTF-8");
      c = (c << 6) | (b & 0x3f);
    }
    const least = extra === 3 ? 0x10000 : extra === 2 ? 0x800 : 0x80;
    if (c < least || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) {
      throw new ConvergeDecodeError("invalid UTF-8");
    }
    out += String.fromCodePoint(c);
  }
  return out;
}

function writeTarget(w: Writer, map: MapTarget): void {
  // A clientId is never 0, so 0 marks a root name.
  if (typeof map === "string") {
    w.uint(0);
    w.string(map);
  } else {
    w.opId(map);
  }
}

function readTarget(r: Reader): MapTarget {
  const client = r.uint();
  if (client === 0) return r.string();
  if (!isClientId(client)) throw new ConvergeDecodeError("clientId is out of range");
  return { client, counter: r.uint() };
}

function writePrimitive(w: Writer, v: Primitive): void {
  if (v === null) w.byte(VAL_NULL);
  else if (v === false) w.byte(VAL_FALSE);
  else if (v === true) w.byte(VAL_TRUE);
  else if (typeof v === "number") {
    w.byte(VAL_NUMBER);
    w.float(v);
  } else if (typeof v === "string") {
    w.byte(VAL_STRING);
    w.string(v);
  } else {
    w.byte(VAL_BYTES);
    w.bytes(v);
  }
}

function readPrimitive(r: Reader, tag: number): Primitive {
  switch (tag) {
    case VAL_NULL:
      return null;
    case VAL_FALSE:
      return false;
    case VAL_TRUE:
      return true;
    case VAL_NUMBER:
      return r.float();
    case VAL_STRING:
      return r.string();
    case VAL_BYTES:
      return r.bytes();
    default:
      throw new ConvergeDecodeError(`unknown value tag ${tag}`);
  }
}

function writePosition(w: Writer, at: InsertPosition): void {
  if (at.side === "L") {
    w.byte(POS_LEFT);
    w.opId(at.parent);
    return;
  }
  if (at.parent === null) {
    w.byte(at.right === null ? POS_ROOT_TO_END : POS_ROOT);
    w.string(at.list);
  } else {
    w.byte(at.right === null ? POS_RIGHT_TO_END : POS_RIGHT);
    w.opId(at.parent);
  }
  if (at.right !== null) w.opId(at.right);
}

function readPosition(r: Reader): InsertPosition {
  const tag = r.byte();
  switch (tag) {
    case POS_LEFT:
      return { side: "L", parent: r.opId() };
    case POS_RIGHT_TO_END:
      return { side: "R", parent: r.opId(), right: null };
    case POS_RIGHT:
      return { side: "R", parent: r.opId(), right: r.opId() };
    case POS_ROOT_TO_END:
      return { side: "R", parent: null, list: r.string(), right: null };
    case POS_ROOT:
      return { side: "R", parent: null, list: r.string(), right: r.opId() };
    default:
      throw new ConvergeDecodeError(`unknown position tag ${tag}`);
  }
}

function writeOp(w: Writer, op: WireOp): void {
  switch (op.t) {
    case "skip":
      w.byte(OP_SKIP);
      return;
    case "insert":
      w.byte(op.value === undefined ? OP_INSERT_DELETED : OP_INSERT);
      writePosition(w, op.at);
      if (op.value !== undefined) writePrimitive(w, op.value);
      return;
    case "remove":
      w.byte(OP_REMOVE);
      w.opId(op.target);
      return;
    case "set":
      w.byte(OP_SET);
      writeTarget(w, op.map);
      w.string(op.key);
      if ("ref" in op.value) {
        w.byte(VAL_REF);
        w.opId(op.value.ref);
      } else {
        writePrimitive(w, op.value.prim);
      }
      return;
    case "unset":
      w.byte(OP_UNSET);
      writeTarget(w, op.map);
      w.string(op.key);
      return;
    case "create":
      w.byte(OP_CREATE);
      writeTarget(w, op.map);
      return;
  }
}

function readOp(r: Reader): WireOp {
  const tag = r.byte();
  switch (tag) {
    case OP_SKIP:
      return SKIP;
    case OP_INSERT:
      return { t: "insert", at: readPosition(r), value: readPrimitive(r, r.byte()) };
    case OP_INSERT_DELETED:
      return { t: "insert", at: readPosition(r), value: undefined };
    case OP_REMOVE:
      return { t: "remove", target: r.opId() };
    case OP_SET: {
      const map = readTarget(r);
      const key = r.string();
      const valueTag = r.byte();
      const value: WireValue =
        valueTag === VAL_REF ? { ref: r.opId() } : { prim: readPrimitive(r, valueTag) };
      return { t: "set", map, key, value };
    }
    case OP_UNSET:
      return { t: "unset", map: readTarget(r), key: r.string() };
    case OP_CREATE:
      return { t: "create", map: readTarget(r) };
    default:
      throw new ConvergeDecodeError(`unknown op tag ${tag}`);
  }
}

/** Every OpId that must be integrated before `op` can be (ADR 0001 §6). */
export function dependencies(op: WireOp): readonly OpId[] {
  const deps: OpId[] = [];
  switch (op.t) {
    case "skip":
      break;
    case "insert":
      if (op.at.parent !== null) deps.push(op.at.parent);
      if (op.at.side === "R" && op.at.right !== null) deps.push(op.at.right);
      break;
    case "remove":
      deps.push(op.target);
      break;
    case "set":
      if (typeof op.map !== "string") deps.push(op.map);
      if ("ref" in op.value) deps.push(op.value.ref);
      break;
    case "unset":
    case "create":
      if (typeof op.map !== "string") deps.push(op.map);
      break;
  }
  return deps;
}

function writeBlocks(w: Writer, blocks: readonly Block[]): void {
  w.uint(blocks.length);
  for (const b of blocks) {
    const payload = new Writer();
    for (const op of b.ops) writeOp(payload, op);
    w.uint(b.client);
    w.uint(b.start);
    w.uint(b.ops.length);
    w.uint(b.lamport);
    w.bytes(payload.finish());
  }
}

function readBlock(r: Reader): Block {
  const client = r.client();
  const start = r.uint();
  const len = r.uint();
  const lamport = r.uint();
  const payload = r.sub(r.length());
  // Every op takes at least one byte, so this also bounds the arrays below.
  if (len === 0 || len > payload.remaining) throw new ConvergeDecodeError("block length is invalid");
  if (!Number.isSafeInteger(start + len) || !Number.isSafeInteger(lamport + len)) {
    throw new ConvergeDecodeError("block exceeds 2^53-1");
  }
  const ops: WireOp[] = [];
  const sizes: number[] = [];
  for (let i = 0; i < len; i++) {
    const at = payload.pos;
    const op = readOp(payload);
    for (const d of dependencies(op)) {
      if (d.client === client && d.counter >= start + i) {
        throw new ConvergeDecodeError("op depends on itself or on a later op");
      }
    }
    ops.push(op);
    sizes.push(payload.pos - at);
  }
  if (payload.remaining > 0) throw new ConvergeDecodeError("trailing bytes in block");
  return { client, start, lamport, ops, sizes };
}

function readBlocks(r: Reader): Block[] {
  const count = r.length();
  const blocks: Block[] = [];
  for (let i = 0; i < count; i++) blocks.push(readBlock(r));
  if (r.remaining > 0) throw new ConvergeDecodeError("trailing bytes");
  return blocks;
}

export function encodeUpdate(blocks: readonly Block[]): Uint8Array {
  const w = new Writer();
  writeBlocks(w, blocks);
  return w.finish();
}

export function decodeUpdate(bytes: Uint8Array): Block[] {
  return readBlocks(new Reader(bytes));
}

export function encodeStateBlocks(blocks: readonly Block[]): Uint8Array {
  const w = new Writer();
  for (const b of STATE_HEADER) w.byte(b);
  writeBlocks(w, blocks);
  return w.finish();
}

export function decodeStateBlocks(bytes: Uint8Array): Block[] {
  const r = new Reader(bytes);
  for (const expected of STATE_HEADER) {
    if (r.byte() !== expected) throw new ConvergeDecodeError("not a Converge state (version 1)");
  }
  return readBlocks(r);
}
