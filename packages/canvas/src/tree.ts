import { attachedIds, connectorsAttachedTo } from "./connectors.js";
import { newId } from "./ids.js";
import type { CanvasNode } from "@openorc/protocol";
import type { DocStore } from "./store.js";

/** The ids that are not inside another id of the same set. */
export function outermost(store: DocStore, ids: Iterable<string>): string[] {
  const set = new Set(ids);
  const inside = (id: string) => {
    for (let node = store.get(id); node; node = store.get(node.parentId)) if (set.has(node.parentId)) return true;
    return false;
  };
  return [...set].filter((id) => store.has(id) && !inside(id));
}

/** Parent, grandparent and so on, up to but not including the canvas. */
export function ancestors(store: DocStore, id: string): CanvasNode[] {
  const out: CanvasNode[] = [];
  let current = store.get(store.get(id)?.parentId ?? "");
  while (current) {
    out.push(current);
    current = store.get(current.parentId);
  }
  return out;
}

/** The layer on the canvas itself that is `id` or holds it. */
export function topLevelOf(store: DocStore, id: string): string | null {
  for (let node = store.get(id); node; node = store.get(node.parentId)) if (node.parentId === store.rootId) return node.id;
  return null;
}

/** Connectors whose both ends are attached inside these layers, which copying them should copy too. */
export function connectorsBetween(store: DocStore, roots: readonly string[]): string[] {
  const inside = new Set(roots.flatMap((id) => store.subtree(id)));
  return connectorsAttachedTo(store.all(), inside)
    .filter((node) => !inside.has(node.id) && node.connector && attachedIds(node.connector).every((id) => inside.has(id)))
    .map((node) => node.id);
}

/** Every layer of the given subtrees, parents first: what a clipboard or a duplicate needs. */
export function collectTrees(store: DocStore, rootIds: readonly string[]): CanvasNode[] {
  return outermost(store, rootIds).flatMap((id) => store.subtree(id).map((nodeId) => store.get(nodeId)!));
}

/**
 * Gives a copied forest fresh ids and hangs its roots under a new parent. Links inside it follow the new ids: parents,
 * and the ends of connectors whose layers were copied with them. `rootIndexes` orders the roots.
 */
export function copyTrees(nodes: readonly CanvasNode[], parentId: string, rootIndexes: readonly string[]): { nodes: CanvasNode[]; roots: string[] } {
  const ids = new Map(nodes.map((node) => [node.id, newId()]));
  const follow = (id: string) => ids.get(id) ?? id;
  const roots: string[] = [];
  const copies = nodes.map((node) => {
    const id = ids.get(node.id)!;
    const insideCopy = ids.has(node.parentId);
    if (!insideCopy) roots.push(id);
    const copy: CanvasNode = { ...node, id, parentId: insideCopy ? ids.get(node.parentId)! : parentId, index: insideCopy ? node.index : (rootIndexes[roots.length - 1] ?? node.index) };
    if (node.connector) {
      const { from, to } = node.connector;
      copy.connector = { ...node.connector, from: "id" in from ? { ...from, id: follow(from.id) } : from, to: "id" in to ? { ...to, id: follow(to.id) } : to };
    }
    return copy;
  });
  return { nodes: copies, roots };
}
