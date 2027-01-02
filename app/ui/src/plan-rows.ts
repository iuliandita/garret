// app/ui/src/plan-rows.ts
// The rows of the plan beside the text: what the store holds, and the rows the
// writer has typed that it does not hold yet, in the places they are meant for.
//
// A typed row names its neighbours by reference and not by id, because the
// neighbour may itself still be on its way to the store: a writer types the
// next title sooner than a slow disk answers for the last one.
import type { ProjectItem } from "./store/source";
import { proseItem } from "./saved-prose";

export interface PlanRef {
  readonly key: string;
  /** Null until the store has the row. */
  id: string | null;
}

export interface PlanSpot {
  parent: PlanRef | null;
  /** The sibling this row follows; null for the first under its parent. */
  after: PlanRef | null;
  type: string;
}

export interface PlanAdded extends PlanRef {
  title: string;
  spot: PlanSpot;
  failed: boolean;
}

export interface PlanNode {
  key: string;
  depth: number;
  type: string;
  item: ProjectItem | null;
  added: PlanAdded | null;
}

const refOf = (node: PlanNode): PlanRef => node.added ?? { key: node.key, id: node.key };

const indexOfRef = (nodes: readonly PlanNode[], ref: PlanRef | null): number =>
  ref === null ? -1 : nodes.findIndex((node) => node.key === ref.key || node.key === ref.id);

/** One past the last row under `index`. */
function subtreeEnd(nodes: readonly PlanNode[], index: number): number {
  const depth = nodes[index]!.depth;
  let end = index + 1;
  while (end < nodes.length && nodes[end]!.depth > depth) end += 1;
  return end;
}

function parentIndex(nodes: readonly PlanNode[], index: number): number {
  const depth = nodes[index]!.depth;
  let at = index - 1;
  while (at >= 0 && nodes[at]!.depth >= depth) at -= 1;
  return at;
}

export function planNodes(items: readonly ProjectItem[], added: readonly PlanAdded[]): PlanNode[] {
  const nodes: PlanNode[] = items.map((item) => ({ key: item.id, depth: item.depth, type: item.type, item, added: null }));
  const stored = new Set(items.map((item) => item.id));
  for (const row of added) {
    if (row.id !== null && stored.has(row.id)) continue;
    const after = indexOfRef(nodes, row.spot.after);
    const parent = indexOfRef(nodes, row.spot.parent);
    const [at, depth] = after >= 0 ? [subtreeEnd(nodes, after), nodes[after]!.depth]
      : parent >= 0 ? [row.spot.after === null ? parent + 1 : subtreeEnd(nodes, parent), nodes[parent]!.depth + 1]
      : [nodes.length, 0];
    nodes.splice(at, 0, { key: row.key, depth, type: row.spot.type, item: null, added: row });
  }
  return nodes;
}

/** The place below `key`, beside it. */
export function spotAfter(nodes: readonly PlanNode[], key: string): PlanSpot | null {
  const at = nodes.findIndex((node) => node.key === key);
  if (at < 0) return null;
  const parent = parentIndex(nodes, at);
  return { parent: parent < 0 ? null : refOf(nodes[parent]!), after: refOf(nodes[at]!), type: nodes[at]!.type };
}

/** What belongs one level under a row that has nothing in it yet: what this
 *  book keeps under others of its type, as parts can hold scenes directly. */
function childType(nodes: readonly PlanNode[], type: string): string {
  const first = nodes.findIndex((node, at) => node.type === type && (nodes[at + 1]?.depth ?? 0) > node.depth);
  if (first >= 0) return nodes[first + 1]!.type;
  return type === "part" ? "chapter" : "scene";
}

/** Whether a row may take others under it here. The store would allow a scene
 *  inside a scene; a plan typed with Tab should not make one by accident. */
export const holdsRows = (type: string): boolean => !proseItem(type);

/** One level in: the last place under the row above it. `nodes` is the plan
 *  without the row being placed. */
export function nestedSpot(nodes: readonly PlanNode[], spot: PlanSpot): PlanSpot | null {
  const at = indexOfRef(nodes, spot.after);
  if (at < 0 || !holdsRows(nodes[at]!.type)) return null;
  const end = subtreeEnd(nodes, at);
  const last = nodes.slice(at + 1, end).filter((node) => node.depth === nodes[at]!.depth + 1).at(-1);
  return {
    parent: refOf(nodes[at]!),
    after: last === undefined ? null : refOf(last),
    type: last?.type ?? childType(nodes, nodes[at]!.type),
  };
}

/** One level out: directly below the row it was under. */
export function unnestedSpot(nodes: readonly PlanNode[], spot: PlanSpot): PlanSpot | null {
  const at = indexOfRef(nodes, spot.parent);
  return at < 0 ? null : spotAfter(nodes, nodes[at]!.key);
}

/** The ids the store is asked with, or null when the row this one belongs
 *  under is not in the store. A neighbour that never got there is passed over
 *  for the one before it. */
export function storedSpot(spot: PlanSpot): { parentId: string | null; afterId: string | null } | null {
  if (spot.parent !== null && spot.parent.id === null) return null;
  let after: PlanRef | null = spot.after;
  while (after !== null && after.id === null) after = "spot" in after ? (after as PlanAdded).spot.after : null;
  return { parentId: spot.parent?.id ?? null, afterId: after?.id ?? null };
}
