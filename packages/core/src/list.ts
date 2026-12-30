/**
 * FugueMax sequence in tree form, one node per element (ADR 0001 §1).
 *
 * Weidner & Kleppmann, "The Art of the Fugue" (2023). The document order is the in-order
 * traversal: left children, the node, right children. Left siblings are ordered by ID. Right siblings
 * are ordered by *reverse* right origin, then by ID; that is what separates FugueMax from Fugue.
 */
import { compareOpId, rootId } from "./ids.ts";
import type { ContainerId, OpId, Primitive } from "./types.ts";

export interface ListNode {
  /** `null` only for the start sentinel. */
  readonly id: OpId | null;
  readonly list: FugueList;
  readonly parent: ListNode | null;
  readonly side: "L" | "R";
  /** The element that followed the left origin at insertion time; `null` is the end of the list. */
  readonly right: ListNode | null;
  /** `undefined` once deleted: tombstones drop their content (ADR 0001 §12). */
  value: Primitive | undefined;
  /** Lowest OpId among the integrated deletes of this element. */
  deletedBy: OpId | null;
  readonly leftKids: ListNode[];
  readonly rightKids: ListNode[];
  prev: ListNode | null;
  next: ListNode | null;
}

export type NodePosition = Pick<ListNode, "parent" | "side" | "right">;

export class FugueList {
  readonly name: string;
  readonly id: ContainerId;
  readonly start: ListNode;
  /** Number of visible elements. */
  visible = 0;

  constructor(name: string) {
    this.name = name;
    this.id = rootId("list", name);
    this.start = {
      id: null,
      list: this,
      parent: null,
      side: "R",
      right: null,
      value: undefined,
      deletedBy: null,
      leftKids: [],
      rightKids: [],
      prev: null,
      next: null,
    };
  }

  /** Tree position for a new element right after `left` (which may be a tombstone or the start). */
  positionAfter(left: ListNode): NodePosition {
    const next = left.next;
    // With right children, `next` is the leftmost descendant of `left`, so it has no left children.
    if (left.rightKids.length > 0 && next !== null) return { parent: next, side: "L", right: null };
    return { parent: left, side: "R", right: next };
  }

  insert(id: OpId, at: NodePosition, value: Primitive | undefined): ListNode {
    const parent = at.parent ?? this.start;
    const node: ListNode = {
      id,
      list: this,
      parent,
      side: at.side,
      right: at.right,
      value,
      deletedBy: null,
      leftKids: [],
      rightKids: [],
      prev: null,
      next: null,
    };
    const siblings = at.side === "L" ? parent.leftKids : parent.rightKids;
    let i = 0;
    for (const sibling of siblings) {
      if (compareSiblings(sibling, node) > 0) break;
      i++;
    }
    this.link(node, this.predecessor(parent, siblings, i, at.side));
    siblings.splice(i, 0, node);
    if (value !== undefined) this.visible++;
    return node;
  }

  /** Returns true if the element was visible. */
  remove(node: ListNode): boolean {
    if (node.value === undefined) return false;
    node.value = undefined;
    this.visible--;
    return true;
  }

  *nodes(): Generator<ListNode> {
    for (let n = this.start.next; n !== null; n = n.next) yield n;
  }

  private predecessor(parent: ListNode, siblings: ListNode[], i: number, side: "L" | "R"): ListNode {
    const before = siblings[i - 1];
    if (before !== undefined) {
      let n = before;
      for (let k = n.rightKids.at(-1); k !== undefined; k = n.rightKids.at(-1)) n = k;
      return n;
    }
    if (side === "R") return parent;
    let first = parent;
    for (let k = first.leftKids[0]; k !== undefined; k = first.leftKids[0]) first = k;
    // Only the sentinel has no predecessor, and it never has left children.
    return first.prev ?? this.start;
  }

  private link(node: ListNode, after: ListNode): void {
    node.prev = after;
    node.next = after.next;
    if (after.next !== null) after.next.prev = node;
    after.next = node;
  }
}

/** Order of two children on the same side of the same parent. */
export function compareSiblings(a: ListNode, b: ListNode): number {
  if (a.side === "R" && a.right !== b.right) return isBefore(a.right, b.right) ? 1 : -1;
  return a.id === null || b.id === null ? 0 : compareOpId(a.id, b.id);
}

/** True if `a` comes before `b` in list order; `null` is the end. Costs their distance. */
function isBefore(a: ListNode | null, b: ListNode | null): boolean {
  if (a === null) return false;
  if (b === null) return true;
  let forward = a.next;
  let backward = a.prev;
  while (forward !== null || backward !== null) {
    if (forward === b) return true;
    if (backward === b) return false;
    forward = forward?.next ?? null;
    backward = backward?.prev ?? null;
  }
  return false;
}
