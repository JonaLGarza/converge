/**
 * The ONLY file in `packages/core/src` allowed to touch ambient nondeterminism
 * (`crypto`, `Date.now`). See ADR 0005 §1, §8 and `scripts/check-determinism.mjs`.
 */
import type { Clock, Rng } from "./types.ts";

/** Minimal shape of Web Crypto, available in browsers and Node >= 19; core ships no DOM/Node lib types. */
interface WebCryptoLike {
  getRandomValues(array: Uint32Array): Uint32Array;
}

/** Cryptographically random float in `[0, 1)` with 53 bits of entropy. */
export const defaultRng: Rng = () => {
  const words = new Uint32Array(2);
  (globalThis as unknown as { crypto: WebCryptoLike }).crypto.getRandomValues(words);
  const hi = (words[0] ?? 0) >>> 5; // 27 bits
  const lo = (words[1] ?? 0) >>> 6; // 26 bits
  return (hi * 67_108_864 + lo) / 9_007_199_254_740_992;
};

/** Wall-clock milliseconds. Used only as the Lamport lower bound. */
export const defaultNow: Clock = () => Date.now();
