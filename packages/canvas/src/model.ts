import type { CanvasNode, CanvasNodePatch, CanvasNodeType, CanvasOp } from "@openorc/protocol";

/**
 * Rules of the canvas document. The layer types live in the protocol, so the app, the core and agents check them the
 * same way; this module applies and inverts their patches.
 */

/** Layer fields patches merge key by key. Their values are never objects, so they compare with ===. */
export const nestedFields = ["style", "attrs"] as const;
export type NestedField = (typeof nestedFields)[number];
const nestedKeys: ReadonlySet<string> = new Set(nestedFields);

/** True for a field patches merge key by key. */
export function isNestedField(key: string): key is NestedField {
  return nestedKeys.has(key);
}

export function applyPatch(node: CanvasNode, patch: CanvasNodePatch): CanvasNode {
  const next: Record<string, unknown> = { ...node };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (nestedKeys.has(key)) next[key] = mergeFlat(next[key] as Record<string, unknown> | undefined, value as Record<string, unknown>);
    else if (value === null) delete next[key];
    else next[key] = value;
  }
  if (next["attrs"] && Object.keys(next["attrs"]).length === 0) delete next["attrs"];
  return next as unknown as CanvasNode;
}

/** The patch that restores a layer's previous values for every key another patch touches. */
export function invertPatch(node: CanvasNode, patch: CanvasNodePatch): CanvasNodePatch {
  const inverse: Record<string, unknown> = {};
  const before = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (nestedKeys.has(key)) {
      const previous = (before[key] ?? {}) as Record<string, unknown>;
      inverse[key] = Object.fromEntries(Object.keys(value as object).map((name) => [name, previous[name] ?? null]));
    } else inverse[key] = before[key] ?? null;
  }
  return inverse as CanvasNodePatch;
}

function mergeFlat(base: Record<string, unknown> | undefined, changes: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null || value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

const defaultTags: Record<CanvasNodeType, string> = { frame: "div", text: "p", image: "img", svg: "svg", connector: "orc-connector" };

export function tagOf(node: Pick<CanvasNode, "type" | "tag">): string {
  return node.tag ?? defaultTags[node.type];
}

/** The layer an op writes or removes. */
export function opTarget(op: CanvasOp): string {
  return op.op === "put" ? op.node.id : op.id;
}
