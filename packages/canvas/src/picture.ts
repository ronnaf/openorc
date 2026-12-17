import type { CanvasNode, CanvasStyle } from "@openorc/protocol";
import { ASSET_PREFIX, assetFileOf } from "./clean.js";
import { arrowHead, capSize, connectorGeometry, connectorStyle, type Point, type Rect } from "./connectors.js";
import { mapImages } from "./css.js";
import { CANVAS_FONT } from "./fonts.js";
import { toHtml } from "./html-write.js";
import { DocStore } from "./store.js";
import { sanitizeSvg } from "./svg.js";
import { connectorsBetween, outermost } from "./tree.js";

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Where a window is served the canvas's own images from. */
export const CANVAS_IMAGE_URL = "openorc-asset://canvas-assets/";

/**
 * The reset a canvas's layers draw on, scoped under `scope`: close to Tailwind's preflight, as their code assumes. Inline
 * styles always win over it, and the app's theme never reaches it. The editor and pictures of a canvas share it.
 */
export function worldCss(scope: string): string {
  return [
    `${scope}{font-family:${CANVAS_FONT},ui-sans-serif,system-ui,sans-serif;font-size:16px;font-weight:400;line-height:normal;letter-spacing:normal;color:#000;color-scheme:light;-webkit-font-smoothing:auto}`,
    `${scope} *{box-sizing:border-box;margin:0}`,
    `${scope} :where(button,input,textarea,select){font:inherit;color:inherit;background:none;border:0;padding:0;appearance:none}`,
    `${scope} :where(ul,ol){list-style:none;padding:0}`,
    `${scope} :where(h1,h2,h3,h4,h5,h6){font-size:inherit;font-weight:inherit}`,
    `${scope} :where(a){color:inherit;text-decoration:inherit}`,
    `${scope} :where(img,svg){display:block;max-width:none}`,
    `${scope} :focus{outline:none}`,
    // An image on the web, which a canvas never fetches: its place, with its description.
    `${scope} [data-image-elsewhere]{display:grid;place-items:center;padding:8px;background:#eef0f3;color:#6b7280;font-size:12px;text-align:center;overflow:hidden}`,
  ].join("\n");
}

/** A stored image source as a window loads it. Images on the web are not fetched, so a design never calls out when drawn. */
export function imageAddress(src: string | undefined): string | null {
  if (src?.startsWith(ASSET_PREFIX)) return CANVAS_IMAGE_URL + src.slice(ASSET_PREFIX.length);
  return src?.startsWith("data:image/") ? src : null;
}

/**
 * A style value's images as a window loads them: the canvas's own and inline ones. One on the web becomes none, so a
 * design never calls out, and a reference within the page (`#id`) stays. Null when the value may name an image in a
 * form that cannot be read, so it is not drawn at all.
 */
export function drawnImages(value: string): string | null {
  return mapImages(value, (address, written) => {
    const file = assetFileOf(address);
    if (file) return `url("${CANVAS_IMAGE_URL}${file}")`;
    return address.startsWith("data:image/") || address.startsWith("#") ? written : "none";
  });
}

/** Style values as a canvas draws them: only images it may load are named, and a value it cannot read is left out. */
export function drawnValues(style: CanvasStyle): CanvasStyle {
  const drawn: CanvasStyle = {};
  for (const [key, value] of Object.entries(style)) {
    const shown = typeof value === "string" ? drawnImages(value) : value;
    if (shown !== null) drawn[key] = shown;
  }
  return drawn;
}

/**
 * A layer's style as a canvas draws it. One on the canvas itself is placed by its left and top, and with no width of its
 * own it hugs its content, as the canvas has no width for it to fill. A board keeps its content inside, a hidden layer
 * is not drawn, and only images a canvas may load are named.
 */
export function drawnStyle(node: CanvasNode, onCanvas: boolean): CanvasStyle {
  const style = drawnValues(node.style);
  if (onCanvas) {
    style["position"] = "absolute";
    style["width"] ??= "max-content";
    if (node.type === "frame") style["overflow"] = "hidden";
  }
  if (node.hidden) style["display"] = "none";
  return style;
}

/** A layer as a picture draws it: what the editor draws, with the same style, text runs and cleaned SVG. */
function drawnNode(node: CanvasNode, canvasId: string): CanvasNode {
  const { hidden: _hidden, ...drawn } = node;
  return {
    ...drawn,
    style: drawnStyle(node, node.parentId === canvasId),
    ...(node.spans ? { spans: node.spans.map((span) => (span.style ? { ...span, style: drawnValues(span.style) } : span)) } : {}),
    ...(node.svg !== undefined ? { svg: sanitizeSvg(node.svg) } : {}),
  };
}

/** A picture's page: a shell that loads nothing and runs nothing, and the layers to put in its world. */
export interface PicturePage {
  shell: string;
  layers: string;
}

/**
 * A page drawing a canvas as its editor does, for a picture of it, on `background`. Layers carry data-id for measuring,
 * and each connector is an empty svg in its place among them, drawn once the layers it joins are measured
 * (`connectorSvg`). The layers go into the shell's world after it loads, so a large canvas is never one long address.
 */
export function picturePage(nodes: readonly CanvasNode[], canvasId: string, background = "#fff"): PicturePage {
  const store = new DocStore(
    canvasId,
    nodes.map((node) => drawnNode(node, canvasId)),
  );
  const layers = store
    .children(canvasId)
    .map((id) => (store.get(id)!.type === "connector" ? `<svg data-connector="${escape(id)}"></svg>` : toHtml(store, [id], { placement: true, ids: true, src: imageAddress })))
    .join("");
  const policy = "default-src 'none'; img-src openorc-asset: data:; style-src 'unsafe-inline'; font-src data:";
  const page = `html,body{margin:0;background:${background};overflow:hidden}.world{position:absolute;left:0;top:0;width:0;height:0;transform-origin:0 0}svg[data-connector]{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible}${worldCss(".world")}`;
  const shell = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${page}</style></head><body><div class="world"></div></body></html>`;
  return { shell, layers };
}

/**
 * A picture of some layers alone: the whole canvas, so each lays out and inherits its type as it does there, with only
 * those layers, what is inside them, and the connectors between them showing. It frames the layers themselves.
 */
export function layersPicture(store: DocStore, ids: readonly string[]): { nodes: CanvasNode[]; focus: string[] } {
  const focus = outermost(store, ids);
  const roots = new Set(focus);
  const shown = new Set([...focus.flatMap((id) => store.subtree(id)), ...connectorsBetween(store, focus)]);
  const nodes = [...store.all()].flatMap((node): CanvasNode[] => {
    if (node.connector) return shown.has(node.id) ? [node] : [];
    if (roots.has(node.id)) return [{ ...node, style: { visibility: "visible", ...node.style } }];
    return shown.has(node.id) ? [node] : [{ ...node, style: { ...node.style, visibility: "hidden" } }];
  });
  return { nodes, focus };
}

const points = (list: readonly Point[]) => list.map((point) => `${point.x},${point.y}`).join(" ");

function capMarkup(kind: "none" | "arrow" | "dot", tip: Point, angle: number, size: number, color: string): string {
  if (kind === "arrow") return `<polygon points="${points(arrowHead(tip, angle, size))}" fill="${color}"/>`;
  if (kind === "dot") return `<circle cx="${tip.x}" cy="${tip.y}" r="${size / 2.5}" fill="${color}"/>`;
  return "";
}

/** Width of a label's words, near enough for a picture, which cannot measure them. */
const LABEL_CHAR = 6.6;

/**
 * The inside of a connector's svg on a picture: its line, caps and label, joined to the layers as they were measured.
 * Null when a layer it joins was not drawn.
 */
export function connectorSvg(node: CanvasNode, rects: ReadonlyMap<string, Rect>): { markup: string; bounds: Rect } | null {
  if (!node.connector || node.hidden) return null;
  const style = connectorStyle(node);
  const geometry = connectorGeometry(node.connector, (id) => rects.get(id) ?? null, style.strokeWidth);
  if (!geometry) return null;
  const color = escape(style.color);
  const size = capSize(style.strokeWidth);
  const dash = style.dash ? ` stroke-dasharray="${escape(style.dash)}"` : "";
  const line = `<path d="${geometry.d}" fill="none" stroke="${color}" stroke-width="${style.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;
  const caps = capMarkup(node.connector.start, geometry.from, geometry.fromAngle, size, color) + capMarkup(node.connector.end, geometry.to, geometry.toAngle, size, color);
  const text = node.text?.trim();
  if (!text) return { markup: line + caps, bounds: geometry.bounds };
  const width = text.length * LABEL_CHAR + 12;
  const { x, y } = geometry.middle;
  const label = `<rect x="${x - width / 2}" y="${y - 10}" width="${width}" height="20" rx="4" fill="#fff"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-family="${CANVAS_FONT}, system-ui, sans-serif" font-size="12" fill="#4b5563">${escape(text)}</text>`;
  return { markup: line + caps + label, bounds: geometry.bounds };
}
