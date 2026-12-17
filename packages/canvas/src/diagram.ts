import dagre from "@dagrejs/dagre";
import type { CanvasDiagramBox, CanvasDiagramLink, CanvasNode, CanvasOp, CanvasSide, CanvasStyle } from "@openorc/protocol";
import type { Point, Rect } from "./connectors.js";
import { newId } from "./ids.js";
import { CANVAS_FONT } from "./fonts.js";
import { connectorName, textName } from "./names.js";
import { generateNKeysBetween } from "./order.js";

export interface DiagramRequest {
  canvasId: string;
  boxes: readonly CanvasDiagramBox[];
  links: readonly CanvasDiagramLink[];
  direction: "down" | "right";
  /** The diagram's top-left corner. */
  origin: Point;
  /** The index of the canvas's topmost layer, so the diagram lands above everything. */
  after: string | null;
}

export interface Diagram {
  ops: CanvasOp[];
  /** The layer made for each box, by the box's key. */
  ids: Record<string, string>;
  bounds: Rect;
  warnings: string[];
}

type Tone = NonNullable<CanvasDiagramBox["tone"]>;
type Shape = NonNullable<CanvasDiagramBox["shape"]>;

/** Soft fills with dark text: they read on a light canvas and a dark one, and in anyone's theme once shared. */
export const diagramTones: Record<Tone, { fill: string; border: string; text: string }> = {
  neutral: { fill: "#ffffff", border: "#d4d4d8", text: "#18181b" },
  blue: { fill: "#e3edff", border: "#a3c1f5", text: "#0f2f66" },
  green: { fill: "#def5e6", border: "#97d3ac", text: "#0e3b22" },
  amber: { fill: "#fdf1cf", border: "#e9c770", text: "#4a3305" },
  red: { fill: "#fde4e2", border: "#efa9a5", text: "#5c1512" },
  purple: { fill: "#ede6ff", border: "#bfaef3", text: "#2e1a66" },
};

interface ShapeLook {
  radius: string | number;
  minWidth: number;
  maxWidth: number;
  textAlign: "center" | "left";
  tone: Tone;
  /** How much larger than its text the shape draws, so round shapes keep their words inside. */
  grow: number;
}

const shapes: Record<Shape, ShapeLook> = {
  box: { radius: 10, minWidth: 120, maxWidth: 240, textAlign: "center", tone: "neutral", grow: 1 },
  pill: { radius: 999, minWidth: 96, maxWidth: 240, textAlign: "center", tone: "neutral", grow: 1 },
  ellipse: { radius: "50%", minWidth: 120, maxWidth: 220, textAlign: "center", tone: "neutral", grow: 1.35 },
  note: { radius: 4, minWidth: 160, maxWidth: 220, textAlign: "left", tone: "amber", grow: 1 },
};

const font = { size: 14, lineHeight: 20, charWidth: 7.3, slack: 1.08, family: `${CANVAS_FONT}, ui-sans-serif, system-ui, sans-serif` };
const padding = { x: 16, y: 12 };
const border = 1;
const spacing = { nodesep: 40, ranksep: 64, edgesep: 20 };
const labelFont = { charWidth: 6.6, height: 22, padding: 8 };

/**
 * Lays out boxes and the links between them, and writes them as layers: each box a text layer, each link a connector
 * attached to its boxes, so the diagram keeps its arrows when anyone moves a box.
 */
export function diagramOps(request: DiagramRequest): Diagram {
  const warnings: string[] = [];
  const boxes = uniqueBoxes(request.boxes, warnings);
  const keys = new Set(boxes.map((box) => box.key));
  const links = request.links.filter((link) => keptLink(link, keys, warnings));
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: request.direction === "right" ? "LR" : "TB", ...spacing, marginx: 0, marginy: 0 });
  for (const box of boxes) graph.setNode(box.key, boxSize(box));
  for (const [index, link] of links.entries()) graph.setEdge(link.from, link.to, link.label ? { width: labelWidth(link.label), height: labelFont.height, labelpos: "c" } : {}, String(index));
  dagre.layout(graph);

  const ids = Object.fromEntries(boxes.map((box) => [box.key, newId()]));
  const indexes = generateNKeysBetween(request.after, null, links.length + boxes.length);
  const rects = placedBoxes(graph, boxes, request);
  const connectors = links.map((link, index): CanvasOp => ({ op: "put", node: linkNode(link, request, ids, rects, indexes[index]!) }));
  const layers = boxes.map((box, index): CanvasOp => ({ op: "put", node: boxNode(box, ids[box.key]!, request.canvasId, rects.get(box.key)!, indexes[links.length + index]!) }));
  const size = graph.graph();
  return { ops: [...connectors, ...layers], ids, bounds: { ...request.origin, width: Math.round(size.width ?? 0), height: Math.round(size.height ?? 0) }, warnings };
}

function uniqueBoxes(boxes: readonly CanvasDiagramBox[], warnings: string[]): CanvasDiagramBox[] {
  const seen = new Set<string>();
  return boxes.filter((box) => {
    if (!seen.has(box.key)) {
      seen.add(box.key);
      return true;
    }
    warnings.push(`Box "${box.key}" is listed twice; the first one was drawn.`);
    return false;
  });
}

function keptLink(link: CanvasDiagramLink, keys: ReadonlySet<string>, warnings: string[]): boolean {
  const missing = [link.from, link.to].filter((key) => !keys.has(key));
  if (missing.length) warnings.push(`A link names ${missing.map((key) => `"${key}"`).join(" and ")}, which no box has; it was left out.`);
  else if (link.from === link.to) warnings.push(`A link from "${link.from}" to itself was left out.`);
  return !missing.length && link.from !== link.to;
}

/** The nearest even number of pixels, so a box's middle lands on a whole pixel and arrows between boxes run straight. */
const even = (pixels: number) => Math.round(pixels / 2) * 2;

/**
 * The box's size before a window draws it: its words at 14px, with room for a font wider than the estimate, wrapped
 * inside the shape's widest.
 */
export function boxSize(box: CanvasDiagramBox): { width: number; height: number } {
  const look = shapes[box.shape ?? "box"];
  const paragraphs = box.label.split("\n").map((line) => Math.ceil(line.length * font.charWidth * font.slack));
  const edges = (padding.x + border) * 2;
  const width = Math.min(look.maxWidth, Math.max(look.minWidth, Math.max(...paragraphs) + edges));
  const lines = paragraphs.reduce((sum, length) => sum + Math.max(1, Math.ceil(length / (width - edges))), 0);
  const height = lines * font.lineHeight + (padding.y + border) * 2;
  return { width: even(width * look.grow), height: even(height * look.grow) };
}

function labelWidth(label: string): number {
  return Math.min(200, Math.ceil(label.length * labelFont.charWidth) + labelFont.padding * 2);
}

/**
 * Where each box goes. A rank's boxes line up on the side links come in by rather than at their middles, so the links
 * into boxes of different sizes still fork at one line.
 */
function placedBoxes(graph: { node(key: string): Rect }, boxes: readonly CanvasDiagramBox[], request: DiagramRequest): Map<string, Rect> {
  const flow = request.direction === "down" ? ({ at: "y", size: "height" } as const) : ({ at: "x", size: "width" } as const);
  const deepest = new Map<number, number>();
  for (const box of boxes) {
    const node = graph.node(box.key);
    deepest.set(node[flow.at], Math.max(deepest.get(node[flow.at]) ?? 0, node[flow.size]));
  }
  return new Map(
    boxes.map((box) => {
      const node = graph.node(box.key);
      const rect = { x: request.origin.x + node.x - node.width / 2, y: request.origin.y + node.y - node.height / 2, width: node.width, height: node.height };
      rect[flow.at] = request.origin[flow.at] + node[flow.at] - deepest.get(node[flow.at])! / 2;
      return [box.key, { ...rect, x: Math.round(rect.x), y: Math.round(rect.y) }];
    }),
  );
}

function boxNode(box: CanvasDiagramBox, id: string, canvasId: string, rect: Rect, index: string): CanvasNode {
  const look = shapes[box.shape ?? "box"];
  const tone = diagramTones[box.tone ?? look.tone];
  const style: CanvasStyle = {
    left: rect.x,
    top: rect.y,
    width: rect.width,
    minHeight: rect.height,
    margin: 0,
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    justifyContent: look.textAlign === "center" ? "center" : "flex-start",
    padding: `${padding.y}px ${padding.x}px`,
    background: tone.fill,
    border: `${border}px solid ${tone.border}`,
    borderRadius: look.radius,
    color: tone.text,
    fontFamily: font.family,
    fontSize: font.size,
    fontWeight: 500,
    lineHeight: `${font.lineHeight}px`,
    textAlign: look.textAlign,
    whiteSpace: "pre-wrap",
  };
  return { id, type: "text", parentId: canvasId, index, name: textName(box.label), style, text: box.label };
}

/** The sides a link leaves and enters by when it runs the way the layout does. */
const forwardSides: Record<DiagramRequest["direction"], [CanvasSide, CanvasSide]> = { down: ["bottom", "top"], right: ["right", "left"] };

/** Links leave the side facing the next rank and enter the opposite one; links running back up the layout pick their own sides. */
function linkNode(link: CanvasDiagramLink, request: DiagramRequest, ids: Record<string, string>, rects: ReadonlyMap<string, Rect>, index: string): CanvasNode {
  const from = rects.get(link.from)!;
  const to = rects.get(link.to)!;
  const forward = request.direction === "down" ? to.y > from.y + from.height : to.x > from.x + from.width;
  const sides = forward ? forwardSides[request.direction] : null;
  const end = (key: string, side: CanvasSide | undefined) => (side ? { id: ids[key]!, side } : { id: ids[key]! });
  return {
    id: newId(),
    type: "connector",
    parentId: request.canvasId,
    index,
    name: connectorName(link.label),
    style: link.dashed ? { strokeDasharray: "6 5" } : {},
    ...(link.label ? { text: link.label } : {}),
    connector: { from: end(link.from, sides?.[0]), to: end(link.to, sides?.[1]), route: "elbow", start: "none", end: "arrow" },
  };
}
