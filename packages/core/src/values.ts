import { ConvergeValueError } from "./errors.ts";
import type { Primitive, Value } from "./types.ts";

/** Returns true if `s` contains an unpaired UTF-16 surrogate. */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/** Validates a map key (ADR 0001 §7). Throws ConvergeValueError. */
export function assertValidKey(key: string): void {
  if (typeof key !== "string") throw new ConvergeValueError("map keys must be strings");
  if (hasLoneSurrogate(key)) throw new ConvergeValueError("map keys must not contain lone surrogates");
}

/**
 * Validates and canonicalises a primitive value at the API boundary (ADR 0001 §7):
 * NaN and ±Infinity are rejected, -0 becomes +0, lone surrogates are rejected.
 */
export function normalizePrimitive(value: unknown): Primitive {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ConvergeValueError(`non-finite number: ${value}`);
    return value === 0 ? 0 : value;
  }
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) throw new ConvergeValueError("string contains a lone surrogate");
    return value;
  }
  if (value instanceof Uint8Array) return value;
  throw new ConvergeValueError(`unsupported value type: ${describe(value)}`);
}

/** Like `normalizePrimitive`, but also accepts container references (map values only). */
export function normalizeValue(value: unknown): Value {
  if (typeof value === "object" && value !== null && !(value instanceof Uint8Array) && "ref" in value) {
    return value as Value;
  }
  return normalizePrimitive(value);
}

/**
 * Compares two strings by their UTF-8 byte sequences (ADR 0001 §7 map-key order).
 * For well-formed strings this equals code-point order, which differs from JS `<` (UTF-16 order)
 * for characters above the BMP versus U+E000..U+FFFF.
 */
export function compareUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = a.codePointAt(i) ?? 0;
    const cb = b.codePointAt(i) ?? 0;
    if (ca !== cb) return ca < cb ? -1 : 1;
    if (ca > 0xffff) i++;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function describe(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
