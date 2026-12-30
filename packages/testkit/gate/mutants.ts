import type { Plugin } from "vite";

/**
 * Deliberate bugs in the core (ADR 0006 §7). Each one replaces a piece of a core source file while
 * the tests are compiled, so no mutant code exists in the core or in any build.
 */
export interface Mutant {
  readonly id: string;
  readonly file: string;
  /** Must occur exactly once in the file. */
  readonly find: string;
  readonly replace: string;
}

export const MUTANTS: readonly Mutant[] = [
  {
    id: "lww-tiebreak-flipped",
    file: "lamport.ts",
    find: "a.client < b.client ? -1 : 1",
    replace: "a.client < b.client ? 1 : -1",
  },
  {
    id: "lamport-not-bumped-on-receive",
    file: "store.ts",
    find: "this.maxLamport = Math.max(this.maxLamport, lamport);",
    replace: "",
  },
  {
    id: "no-buffering",
    file: "store.ts",
    find: "!dependencies(p.op).every((d) => this.has(d))",
    replace: "false",
  },
  {
    id: "no-duplicate-check",
    file: "store.ts",
    find: "Math.max(0, known - b.start)",
    replace: "0",
  },
  {
    id: "fugue-sibling-order",
    file: "list.ts",
    find: 'a.side === "R" && a.right !== b.right',
    replace: "false",
  },
  {
    id: "wrong-origin-side",
    file: "list.ts",
    find: "left.rightKids.length > 0 && next !== null",
    replace: "false",
  },
  {
    id: "unsorted-encode-state",
    file: "store.ts",
    find: "[...this.clients].sort(([a], [b]) => a - b)",
    replace: "[...this.clients]",
  },
  {
    id: "dead-container-discarded",
    file: "store.ts",
    find: 'log.records[id.counter]?.t !== "create"',
    replace: "true",
  },
  {
    id: "delete-without-counter",
    file: "txn.ts",
    find: 'emit({ t: "remove", target: node.id })',
    replace: "list.remove(node)",
  },
  {
    id: "equal-z-keys-not-split",
    file: "zorder.ts",
    find: 'prev === null ? "" : place(prev)',
    replace: 'prev === null ? "" : prev.z',
  },
  {
    id: "coalescing-skips-counters",
    file: "doc.ts",
    find: "{ client: this.clientId, start, lamport, ops }",
    replace: "{ client: this.clientId, start: ops.length > 1 ? start + 1 : start, lamport, ops }",
  },
];

/** Applies the mutant called `id`, or nothing if it is undefined. */
export function mutantPlugin(id: string | undefined): Plugin[] {
  if (id === undefined || id === "") return [];
  const mutant = MUTANTS.find((m) => m.id === id);
  if (mutant === undefined) throw new Error(`unknown CONVERGE_MUTANT "${id}"`);
  return [
    {
      name: "converge-mutant",
      enforce: "pre",
      transform(code, path) {
        if (!path.endsWith(`/packages/core/src/${mutant.file}`)) return null;
        const parts = code.split(mutant.find);
        if (parts.length !== 2) this.error(`mutant ${id}: its pattern occurs ${parts.length - 1} times`);
        // The gate checks this mark, so it can tell that the mutant it asked for is the one that runs.
        return { code: `${parts.join(mutant.replace)}\nglobalThis.convergeMutant = "${id}";\n`, map: null };
      },
    },
  ];
}
