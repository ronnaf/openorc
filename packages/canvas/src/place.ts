import type { CanvasNode } from "@openorc/protocol";
import type { Point, Rect } from "./connectors.js";
import { pixels } from "./css.js";

/** Room left between earlier work and what is placed beside it. */
const MARGIN = 160;

/**
 * A top-level layer's box as its own style places it. Where it leaves its size to its content, the box is a guess:
 * this is for placing new work beside old before any window has drawn it, never for drawing.
 */
export function styledRect(node: CanvasNode): Rect | null {
  if (node.type === "connector") return connectorRect(node);
  const x = pixels(node.style["left"]) ?? 0;
  const y = pixels(node.style["top"]) ?? 0;
  const width = pixels(node.style["width"]) ?? pixels(node.style["minWidth"]) ?? guessWidth(node);
  const height = pixels(node.style["height"]) ?? pixels(node.style["minHeight"]) ?? guessHeight(node, width);
  return { x, y, width, height };
}

/** Everything on the canvas, by its layers' own styles. Null for an empty canvas. */
export function contentBounds(nodes: Iterable<CanvasNode>, canvasId: string): Rect | null {
  let bounds: Rect | null = null;
  for (const node of nodes) {
    if (node.parentId !== canvasId || node.hidden) continue;
    const rect = styledRect(node);
    if (rect) bounds = bounds ? union(bounds, rect) : rect;
  }
  return bounds;
}

/** Where new work goes so it overlaps nothing: right of everything, level with its top. */
export function freeSpot(nodes: Iterable<CanvasNode>, canvasId: string): Point {
  const bounds = contentBounds(nodes, canvasId);
  return bounds ? { x: Math.round(bounds.x + bounds.width + MARGIN), y: Math.round(bounds.y) } : { x: 0, y: 0 };
}

function connectorRect(node: CanvasNode): Rect | null {
  const points = [node.connector?.from, node.connector?.to].flatMap((end) => (end && "x" in end ? [end] : []));
  if (!points.length) return null;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

function guessWidth(node: CanvasNode): number {
  if (node.type !== "text") return 100;
  const longest = Math.max(...(node.text ?? "").split("\n").map((line) => line.length));
  return Math.min(600, Math.max(20, longest * (fontSize(node) * 0.55)));
}

function guessHeight(node: CanvasNode, width: number): number {
  if (node.type !== "text") return 100;
  const size = fontSize(node);
  const perLine = Math.max(1, Math.floor(width / (size * 0.55)));
  const lines = (node.text ?? "").split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / perLine)), 0);
  return lines * size * 1.4;
}

function fontSize(node: CanvasNode): number {
  return pixels(node.style["fontSize"]) ?? 16;
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}
