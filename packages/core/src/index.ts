/**
 * @converge/core: public API (ADR 0005). This is the only entry point of the package.
 */
export { Absent } from "./absent.ts";
export { Doc, type LoadDeps } from "./doc.ts";
export {
  ConvergeDecodeError,
  ConvergeError,
  ConvergeReentrancyError,
  ConvergeValueError,
  NotImplementedError,
} from "./errors.ts";
export {
  asClientId,
  compareOpId,
  containerKey,
  generateClientId,
  isClientId,
  MAX_CLIENT_ID,
  rootId,
} from "./ids.ts";
export { compareLww, type LwwStamp, nextLamport } from "./lamport.ts";
export type {
  ApplyResult,
  ChangeEvent,
  ClientId,
  Clock,
  ContainerId,
  ContainerKind,
  ContainerRef,
  Counter,
  Delta,
  DocEvents,
  DocOptions,
  Lamport,
  ListHandle,
  MapHandle,
  OpId,
  Origin,
  PendingLimits,
  Primitive,
  Rng,
  StateVector,
  TxnOptions,
  TxnResult,
  Value,
} from "./types.ts";
export {
  assertValidKey,
  compareUtf8,
  hasLoneSurrogate,
  normalizePrimitive,
  normalizeValue,
} from "./values.ts";
export { between, compareZ, type ZShape } from "./zorder.ts";
