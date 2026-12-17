import {
  collectTrees,
  connectorGeometry,
  connectorStyle,
  connectorsAttachedTo,
  connectorsBetween,
  copyTrees,
  generateKeyBetween,
  indexesOnTop,
  movedConnector,
  outermost,
  pixels,
  restack,
  type Change,
  type DocStore,
  type HistoryPorts,
  type Point,
  type Rect,
} from "@openorc/canvas";
import type { CanvasNode, CanvasOp } from "@openorc/protocol";
import type { CanvasView } from "./view";

/** How far a copy lands from what it copies. */
export const COPY_OFFSET = 24;

/**
 * Applies ops as the person's edit: sent to the core, and a step of their undo history. `merge` joins steps, such as a
 * drag's moves. Null when the canvas refused the edit, which then changed nothing.
 */
export function edit(view: CanvasView, ops: readonly CanvasOp[], merge?: string): Change | null {
  const change = view.live.edit(ops);
  if (change) view.live.history.record(change, merge, view.selection);
  return change;
}

/** What the undo history works through: the canvas, the selection, and edits sent on without being recorded again. */
export function historyPorts(view: CanvasView): HistoryPorts {
  return { store: view.store, selection: () => view.selection, apply: (ops) => view.live.edit(ops) ?? view.store.apply([]) };
}

/** Takes back the person's latest step, or puts it back, and selects what was selected then. */
export function stepHistory(view: CanvasView, direction: "undo" | "redo"): void {
  const ports = historyPorts(view);
  const selection = direction === "undo" ? view.live.history.undo(ports) : view.live.history.redo(ports);
  if (selection) view.select(selection.filter((id) => view.store.has(id)));
}

/** The selected layers a press acts on: each once, without the ones inside another selected layer. */
export function selectedRoots(view: CanvasView): string[] {
  return outermost(view.store, view.selection);
}

const isUnlocked = (store: DocStore, id: string) => !store.get(id)?.locked;

/** Removes the selection, and the connectors left with nothing to join. */
export function removeSelection(view: CanvasView): void {
  const roots = selectedRoots(view).filter((id) => isUnlocked(view.store, id));
  if (!roots.length) return;
  const gone = new Set(roots.flatMap((id) => view.store.subtree(id)));
  const loose = connectorsAttachedTo(view.store.all(), gone).filter((node) => !gone.has(node.id));
  edit(
    view,
    [...roots, ...loose.map((node) => node.id)].map((id): CanvasOp => ({ op: "remove", id })),
  );
  view.select([]);
}

/** Whether a layer is placed by its left and top: on the canvas itself, or taken out of its frame's flow. */
export function placedFreely(store: DocStore, node: CanvasNode): boolean {
  return node.parentId === store.rootId || node.style["position"] === "absolute";
}

/** A layer moved by a distance: its left and top when it is placed by them, a connector's free ends, else nothing. */
export function movedBy(store: DocStore, node: CanvasNode, dx: number, dy: number): CanvasNode {
  if (node.connector) return { ...node, connector: movedConnector(node.connector, dx, dy) };
  if (!placedFreely(store, node)) return node;
  return { ...node, style: { ...node.style, left: Math.round((pixels(node.style["left"]) ?? 0) + dx), top: Math.round((pixels(node.style["top"]) ?? 0) + dy) } };
}

/** Copies of the selection, a step down and to the right, each just above what it copies. */
export function duplicate(view: CanvasView): void {
  const store = view.store;
  const roots = selectedRoots(view);
  if (!roots.length) return;
  const sources = collectTrees(store, [...roots, ...connectorsBetween(store, roots)]);
  const copied = copyTrees(sources, store.rootId, []);
  const originals = sources.filter((node) => !sources.some((other) => other.id === node.parentId));
  const copies = copied.nodes.map((node) => {
    const at = copied.roots.indexOf(node.id);
    const original = originals[at];
    if (!original) return node;
    const next = store.children(original.parentId).find((id) => store.get(id)!.index > original.index);
    const index = generateKeyBetween(original.index, next ? store.get(next)!.index : null);
    return movedBy(store, { ...node, parentId: original.parentId, index }, COPY_OFFSET, COPY_OFFSET);
  });
  const made = edit(
    view,
    copies.map((node): CanvasOp => ({ op: "put", node })),
  );
  if (made) view.select(copied.roots.filter((id) => copies.find((node) => node.id === id)?.type !== "connector"));
}

/** What a copy carries: the layers, parents first, and where each copied layer sat on the canvas. */
export interface CanvasClip {
  nodes: CanvasNode[];
  rects: Record<string, Rect>;
}

export function selectionClip(view: CanvasView): CanvasClip | null {
  const roots = selectedRoots(view);
  if (!roots.length) return null;
  const rects: Record<string, Rect> = {};
  for (const id of roots) {
    const rect = layerRect(view, id);
    if (rect) rects[id] = rect;
  }
  return { nodes: collectTrees(view.store, [...roots, ...connectorsBetween(view.store, roots)]), rects };
}

/**
 * Puts copied layers on the canvas itself, where they sat when copied, or a step aside when that place is in view; in
 * the middle of the view when it is not. A layer copied out of a frame's flow keeps the place and width it was drawn at.
 */
export function pasteClip(view: CanvasView, clip: CanvasClip): void {
  const store = view.store;
  const keys = indexesOnTop(store, store.rootId, clip.nodes.length);
  const copied = copyTrees(clip.nodes, store.rootId, keys);
  const originals = clip.nodes.filter((node) => !clip.nodes.some((other) => other.id === node.parentId));
  const placed = copied.nodes.map((node) => {
    const at = copied.roots.indexOf(node.id);
    const rect = at >= 0 ? clip.rects[originals[at]!.id] : undefined;
    return rect && node.type !== "connector" ? { ...node, style: { ...node.style, left: Math.round(rect.x), top: Math.round(rect.y), width: node.style["width"] ?? Math.round(rect.width) } } : node;
  });
  const bounds = unionOf(Object.values(clip.rects));
  const shift = pasteShift(view, bounds);
  const moved = placed.map((node) => (copied.roots.includes(node.id) ? movedBy(store, node, shift.x, shift.y) : node));
  const made = edit(
    view,
    moved.map((node): CanvasOp => ({ op: "put", node })),
  );
  if (made) view.select(copied.roots.filter((id) => moved.find((node) => node.id === id)?.type !== "connector"));
}

/** How far pasted layers move: a step aside when where they were is in view, else to the middle of the view. */
function pasteShift(view: CanvasView, bounds: Rect | null): Point {
  const visible = view.visibleRect();
  if (!bounds) return { x: 0, y: 0 };
  if (intersects(bounds, visible)) return { x: COPY_OFFSET, y: COPY_OFFSET };
  return { x: Math.round(visible.x + visible.width / 2 - (bounds.x + bounds.width / 2)), y: Math.round(visible.y + visible.height / 2 - (bounds.y + bounds.height / 2)) };
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function unionOf(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Layers made elsewhere, such as an agent's HTML or a new shape, put on top of the canvas and selected. */
export function addLayers(view: CanvasView, nodes: readonly CanvasNode[], roots: readonly string[], merge?: string): void {
  const made = edit(
    view,
    nodes.map((node): CanvasOp => ({ op: "put", node })),
    merge,
  );
  if (made) view.select(roots);
}

/** Moves the selection by a few pixels. Presses in a row undo together. */
export function nudge(view: CanvasView, dx: number, dy: number): void {
  const store = view.store;
  const moved = selectedRoots(view)
    .map((id) => store.get(id)!)
    .filter((node) => !node.locked)
    .map((node) => ({ before: node, after: movedBy(store, node, dx, dy) }))
    .filter(({ before, after }) => before !== after);
  if (!moved.length) return;
  edit(
    view,
    moved.map(({ after }): CanvasOp =>
      after.connector
        ? { op: "patch", id: after.id, patch: { connector: after.connector } }
        : { op: "patch", id: after.id, patch: { style: { left: after.style["left"]!, top: after.style["top"]! } } },
    ),
    "nudge",
  );
}

/** Brings the selection in front of its siblings, or sends it behind them. */
export function restackSelection(view: CanvasView, to: "front" | "back"): void {
  const store = view.store;
  const byParent = new Map<string, Set<string>>();
  for (const id of selectedRoots(view)) {
    const parent = store.get(id)!.parentId;
    byParent.set(parent, (byParent.get(parent) ?? new Set()).add(id));
  }
  edit(
    view,
    [...byParent].flatMap(([parent, ids]) => restack(store, parent, ids, to)),
  );
}

/** Every layer on the canvas itself. */
export function selectAll(view: CanvasView): void {
  view.select(view.store.children(view.store.rootId).filter((id) => !view.store.get(id)?.hidden));
}

/** A layer's box as drawn, or a connector's line with its caps. */
export function layerRect(view: CanvasView, id: string): Rect | null {
  const node = view.store.get(id);
  if (!node?.connector) return view.worldRect(id);
  return connectorGeometry(node.connector, view.worldRect, connectorStyle(node).strokeWidth)?.bounds ?? null;
}

/** Frames the selection, or everything when nothing is selected. */
export function zoomToFit(view: CanvasView, only: readonly string[] = []): void {
  const ids = only.length ? only : view.store.children(view.store.rootId);
  const bounds = unionOf(ids.map((id) => layerRect(view, id)).filter((rect): rect is Rect => rect !== null));
  if (bounds) view.fit(bounds);
  else view.setCamera({ x: view.size().width / 2, y: view.size().height / 2, zoom: 1 });
}

/** Selects a layer and frames it, as a link to it opens. A layer that is gone leaves the view as it is. */
export function focusLayer(view: CanvasView, id: string): void {
  if (!view.store.has(id)) return;
  view.select([id]);
  const rect = layerRect(view, id);
  if (rect) view.fit(rect);
}
