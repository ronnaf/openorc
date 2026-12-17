import { fromHtml, indexOnTop, indexesOnTop, newId, textName, toHtml, topIndex, type Point, type Rect } from "@openorc/canvas";
import { CANVAS_LIMITS, CanvasImageType, CanvasNodeSchema, type CanvasNode } from "@openorc/protocol";
import { core } from "../rpc";
import { addLayers, pasteClip, removeSelection, selectedRoots, selectionClip, type CanvasClip } from "./commands";
import type { CanvasView } from "./view";

/** Layers copied from a canvas, kept whole so a paste into any canvas of this computer brings them back as they were. */
const CLIP_TYPE = "application/x-openorc-canvas";

const isRect = (value: unknown): value is Rect => typeof value === "object" && value !== null && ["x", "y", "width", "height"].every((key) => Number.isFinite((value as Record<string, unknown>)[key]));

/** Copies the selection: whole for canvases, and as HTML for anywhere else, such as a message to an agent. */
export function copySelection(view: CanvasView, data: DataTransfer): boolean {
  const clip = selectionClip(view);
  if (!clip) return false;
  const html = toHtml(view.store, selectedRoots(view), { pretty: true });
  data.setData(CLIP_TYPE, JSON.stringify(clip));
  data.setData("text/plain", html);
  data.setData("text/html", html);
  return true;
}

export function cutSelection(view: CanvasView, data: DataTransfer): boolean {
  if (!copySelection(view, data)) return false;
  removeSelection(view);
  return true;
}

/** Layers copied from a canvas, read back only when every one is a layer a canvas could hold. */
function readClip(data: DataTransfer): CanvasClip | null {
  const text = data.getData(CLIP_TYPE);
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const { nodes, rects } = (parsed ?? {}) as { nodes?: unknown; rects?: unknown };
  if (!Array.isArray(nodes) || nodes.length > CANVAS_LIMITS.layers || typeof rects !== "object" || rects === null) return null;
  const read = nodes.map((node) => CanvasNodeSchema.safeParse(node));
  const places = Object.entries(rects as Record<string, unknown>);
  if (!read.every((result) => result.success) || !places.every(([, rect]) => isRect(rect))) return null;
  return { nodes: read.map((result) => result.data!), rects: Object.fromEntries(places) as Record<string, Rect> };
}

const middleOf = (view: CanvasView): Point => {
  const visible = view.visibleRect();
  return { x: Math.round(visible.x + visible.width / 2), y: Math.round(visible.y + visible.height / 2) };
};

/** HTML pasted from anywhere, such as an agent's reply: one layer as it is, several in one column. */
function pasteHtml(view: CanvasView, html: string): boolean {
  const store = view.store;
  const read = fromHtml(html, store.rootId, { after: topIndex(store, store.rootId) });
  if (!read.roots.length) return false;
  const at = middleOf(view);
  if (read.roots.length === 1) {
    const nodes = read.nodes.map((node) => (node.id === read.roots[0] ? { ...node, style: { ...node.style, left: at.x, top: at.y } } : node));
    addLayers(view, nodes, read.roots);
    return true;
  }
  const column: CanvasNode = {
    id: newId(),
    type: "frame",
    parentId: store.rootId,
    index: indexOnTop(store, store.rootId),
    name: "Pasted",
    style: { left: at.x, top: at.y, width: 480, display: "flex", flexDirection: "column", gap: 12, padding: 24, background: "#ffffff" },
  };
  const nodes = read.nodes.map((node) => (read.roots.includes(node.id) ? { ...node, parentId: column.id } : node));
  addLayers(view, [column, ...nodes], [column.id]);
  return true;
}

/** Plain words become a text layer in the middle of the view. */
function pasteText(view: CanvasView, text: string): void {
  const store = view.store;
  const at = middleOf(view);
  const node: CanvasNode = {
    id: newId(),
    type: "text",
    parentId: store.rootId,
    index: indexOnTop(store, store.rootId),
    name: textName(text),
    style: { left: at.x, top: at.y, fontSize: 16, lineHeight: "24px", color: "#111827", fontFamily: "Inter, system-ui, sans-serif", ...(text.length > 60 ? { width: 400 } : {}) },
    text,
  };
  addLayers(view, [node], [node.id]);
}

const looksLikeHtml = (text: string) => /^\s*<[a-z!][\s\S]*>\s*$/i.test(text);

/** A paste onto the canvas: layers copied from a canvas, images, HTML, or words. Says why when it could not. */
export async function pasteInto(view: CanvasView, data: DataTransfer): Promise<string | null> {
  const images = [...data.files].filter((file) => CanvasImageType.safeParse(file.type).success);
  if (images.length) return addImages(view, images, middleOf(view));
  const clip = readClip(data);
  if (clip) {
    pasteClip(view, clip);
    return null;
  }
  const html = data.getData("text/html");
  const text = data.getData("text/plain");
  try {
    if (html && pasteHtml(view, html)) return null;
    if (looksLikeHtml(text) && pasteHtml(view, text)) return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (text.trim()) pasteText(view, text.replace(/\r\n?/g, "\n"));
  return null;
}

function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("The image could not be read."));
    reader.readAsDataURL(file);
  });
}

function naturalSize(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const done = (size: { width: number; height: number }) => {
      URL.revokeObjectURL(url);
      resolve(size);
    };
    image.onload = () => done({ width: image.naturalWidth || 320, height: image.naturalHeight || 240 });
    image.onerror = () => done({ width: 320, height: 240 });
    image.src = url;
  });
}

/** The widest an image lands at, so a screenshot from a large screen arrives at a size to work with. */
const IMAGE_WIDTH = 640;

/** Images dropped or pasted onto the canvas, kept by the canvas and placed in a row from `at`. Says why when one could not be added. */
export async function addImages(view: CanvasView, files: readonly File[], at: Point): Promise<string | null> {
  const added: Omit<CanvasNode, "index">[] = [];
  let x = at.x;
  let problem: string | null = null;
  for (const file of files) {
    const type = CanvasImageType.safeParse(file.type);
    if (!type.success) continue;
    try {
      const [data, size] = await Promise.all([base64(file), naturalSize(file)]);
      const { src } = await core.call("canvas.addImage", { canvasId: view.live.canvasId, type: type.data, data });
      const scale = Math.min(1, IMAGE_WIDTH / size.width);
      const width = Math.round(size.width * scale);
      const name = file.name.replace(/\.[^.]+$/, "") || "Image";
      added.push({ id: newId(), type: "image", parentId: view.store.rootId, name, src, style: { left: Math.round(x), top: Math.round(at.y), width, height: Math.round(size.height * scale) } });
      x += width + 24;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  const keys = indexesOnTop(view.store, view.store.rootId, added.length);
  const nodes = added.map((node, i): CanvasNode => ({ ...node, index: keys[i]! }));
  if (nodes.length)
    addLayers(
      view,
      nodes,
      nodes.map((node) => node.id),
    );
  return problem;
}
