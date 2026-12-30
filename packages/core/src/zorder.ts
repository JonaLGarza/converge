import { ConvergeValueError } from "./errors.ts";
import type { OpId, Rng } from "./types.ts";

/** What z-order needs to know about a shape (ADR 0008): its z-key and the ID of its map. */
export interface ZShape {
  readonly id: OpId;
  readonly z: string;
}

/** In ASCII order, so that plain string comparison orders keys. Index 0, "-", sorts below every digit. */
const ALPHABET = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const TOP = ALPHABET.length - 1;
const VALID = /^[-0-9A-Za-z]*$/;
const DIGITS = 62;
/** Digits that count up or down when a key has no neighbour on one side. */
const HEAD = 4;
const HEAD_LIMIT = DIGITS ** HEAD;
const JITTER = 3;

const rank = (s: string, i: number): number => ALPHABET.indexOf(s.charAt(i));
/** Writes `n` in base 62, padded to `width`. */
function base62(n: number, width = 1): string {
  let out = "";
  for (let rest = n; rest > 0; rest = Math.floor(rest / DIGITS))
    out = ALPHABET.charAt((rest % DIGITS) + 1) + out;
  return out.padStart(width, "0");
}

/** Order-preserving: a shorter number is a smaller one, so the number of digits goes first. */
function encodeInt(n: number): string {
  const digits = base62(n);
  return `${digits.length}${digits}`;
}

/**
 * The string that decides a shape's place. It is unique per shape and never a prefix of the one of
 * another shape with the same key. A key that no `between()` could have written counts as "".
 */
function place({ id, z }: ZShape): string {
  const key = typeof z === "string" && VALID.test(z) ? z : "";
  return `${key}-${encodeInt(id.client)}${encodeInt(id.counter)}`;
}

/** Render order, bottom to top (ADR 0008 §1). A total order; 0 only for the same shape and key. */
export function compareZ(a: ZShape, b: ZShape): number {
  const [pa, pb] = [place(a), place(b)];
  return pa === pb ? 0 : pa < pb ? -1 : 1;
}

/**
 * A z-key that puts a shape above `prev` and below `next` (ADR 0008 §2); `null` means no neighbour on
 * that side. Works for equal and malformed keys. If the neighbours are not in order, for example
 * because one of them moved meanwhile, `next` is ignored. Pass the document's `rng`.
 */
export function between(prev: ZShape | null, next: ZShape | null, rng: Rng): string {
  const lo = prev === null ? "" : place(prev);
  const hi = next === null ? null : place(next);
  let key: string;
  if (hi !== null && lo < hi) key = lo === "" ? before(hi) : middle(lo, hi);
  else key = lo === "" ? base62(HEAD_LIMIT / 2, HEAD) : after(lo);
  for (let i = 0; i < JITTER; i++) {
    const r = rng();
    if (!(r >= 0 && r < 1)) throw new ConvergeValueError(`rng() must return a number in [0, 1), got ${r}`);
    key += ALPHABET.charAt(Math.floor(r * DIGITS) + 1);
  }
  return key;
}

// Every key below differs from `hi` at some position, where it is smaller. So it is never a prefix of
// `hi`, and whatever is appended to it (jitter, the shape's ID) cannot carry it past `hi`.

/** The first digits of `s` as a number; those after a "-" or the end count as 0. */
function head(s: string): number {
  const digits = (/^[0-9A-Za-z]*/.exec(s)?.[0] ?? "").slice(0, HEAD).padEnd(HEAD, "0");
  let n = 0;
  for (let i = 0; i < HEAD; i++) n = n * DIGITS + rank(digits, i) - 1;
  return n;
}

/** Counting instead of halving keeps "bring to front" and "send to back" from growing the key. */
function after(lo: string): string {
  const n = head(lo) + 1;
  return n < HEAD_LIMIT ? base62(n, HEAD) : above(lo, 0);
}

function before(hi: string): string {
  const n = head(hi) - 1;
  return n >= 0 ? base62(n, HEAD) : below(hi, 0);
}

/** Greater than `lo`, with which it shares at least the first `from` characters. */
function above(lo: string, from: number): string {
  let i = from;
  while (i < lo.length && rank(lo, i) === TOP) i++;
  const low = i < lo.length ? rank(lo, i) : 0;
  return lo.slice(0, i) + ALPHABET.charAt(Math.ceil((low + TOP) / 2));
}

/** Smaller than `hi`, with which it shares at least the first `from` characters. */
function below(hi: string, from: number): string {
  let i = from;
  // Ends at the latest inside the ID, which always has a character above "0".
  while (rank(hi, i) === 0) i++;
  return hi.slice(0, i) + ALPHABET.charAt(Math.floor(rank(hi, i) / 2));
}

function middle(lo: string, hi: string): string {
  let i = 0;
  while (i < lo.length && lo.charAt(i) === hi.charAt(i)) i++;
  if (i === lo.length) return below(hi, i);
  const [low, high] = [rank(lo, i), rank(hi, i)];
  if (high - low >= 2) return lo.slice(0, i) + ALPHABET.charAt(Math.floor((low + high) / 2));
  return above(lo, i + 1);
}
