import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import type { CanvasOp } from "@openorc/protocol";
import type { DocStore } from "./store.js";

/** Keys for `count` new siblings placed at `position` (0 is the back, the child count is the front). */
export function indexesAt(store: DocStore, parentId: string, position: number, count = 1, excluding: ReadonlySet<string> = new Set()): string[] {
  const siblings = store.children(parentId).filter((id) => !excluding.has(id));
  const at = Math.max(0, Math.min(position, siblings.length));
  const before = at > 0 ? store.get(siblings[at - 1]!)!.index : null;
  const after = at < siblings.length ? store.get(siblings[at]!)!.index : null;
  return generateNKeysBetween(before, after, count);
}

/** The key of the child on top of its siblings, or null when there are none. */
export function topIndex(store: DocStore, parentId: string): string | null {
  const last = store.children(parentId).at(-1);
  return last ? store.get(last)!.index : null;
}

/** Keys that put `count` new children on top of their siblings. */
export function indexesOnTop(store: DocStore, parentId: string, count = 1): string[] {
  return generateNKeysBetween(topIndex(store, parentId), null, count);
}

/** A key that puts a new child on top of its siblings. */
export function indexOnTop(store: DocStore, parentId: string): string {
  return indexesOnTop(store, parentId, 1)[0]!;
}

/** The ops that bring some children of a parent to the front, or send them to the back, keeping their own order. */
export function restack(store: DocStore, parentId: string, ids: ReadonlySet<string>, to: "front" | "back"): CanvasOp[] {
  const chosen = store.children(parentId).filter((id) => ids.has(id));
  if (!chosen.length) return [];
  const rest = store.children(parentId).filter((id) => !ids.has(id));
  const edge = to === "front" ? rest.at(-1) : rest[0];
  const bound = edge ? store.get(edge)!.index : null;
  const keys = to === "front" ? generateNKeysBetween(bound, null, chosen.length) : generateNKeysBetween(null, bound, chosen.length);
  return chosen.map((id, i) => ({ op: "patch", id, patch: { index: keys[i]! } }));
}

export { generateKeyBetween, generateNKeysBetween };
