/** Base class for every error thrown by `@converge/core`. */
export class ConvergeError extends Error {
  override readonly name: string = "ConvergeError";
}

/** An invalid value was passed at the API boundary (ADR 0001 §7). */
export class ConvergeValueError extends ConvergeError {
  override readonly name: string = "ConvergeValueError";
}

/** `transact` or `applyUpdate` was called from inside an event listener (ADR 0005 §5). */
export class ConvergeReentrancyError extends ConvergeError {
  override readonly name: string = "ConvergeReentrancyError";
}

/** Malformed update or state bytes (ADR 0005 §4). Decoding never throws anything else. */
export class ConvergeDecodeError extends ConvergeError {
  override readonly name: string = "ConvergeDecodeError";
}

/**
 * Thrown by every API that is specified by an ADR but not implemented yet.
 * Phase 0 ships the public surface only; phase 1 replaces these.
 */
export class NotImplementedError extends ConvergeError {
  override readonly name: string = "NotImplementedError";
  constructor(what: string, adr: string) {
    super(`${what} is not implemented yet (specified in ${adr}; planned for phase 1)`);
  }
}
