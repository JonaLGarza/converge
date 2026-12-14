import { Doc } from "@converge/core";

/**
 * The document lives outside React render so StrictMode double-invocation cannot create two
 * replicas (ADR 0005 §9). Phase 0: only construction is implemented in the core.
 */
export const doc: Doc = new Doc();
