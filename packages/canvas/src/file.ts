import { CANVAS_LIMITS, CanvasNodeSchema, type CanvasFontData, type CanvasNode } from "@openorc/protocol";
import { assetFileOf, cleanNode, isAssetFile, ASSET_PREFIX } from "./clean.js";
import { isFontFace } from "./fonts.js";

/**
 * A canvas file holds one canvas to hand to someone else: its layers, the images they show and the typefaces they draw
 * in, as JSON. Opening one makes an independent copy; nothing in it runs, and every layer passes the same checks as an edit.
 */
export const CANVAS_FILE_EXTENSION = "orccanvas";
const FORMAT = "openorc.canvas";
const VERSION = 1;
/** The parent top-level layers name in a file, since the canvas that opens it has its own id. */
const ROOT = "canvas";
const base64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Typeface files a canvas file carries at most, and the largest one, base64. Google's files for one script are far smaller. */
const FONT_LIMITS = { faces: 400, base64: 6 * 1024 * 1024 };

export class CanvasFileError extends Error {}

/** The canvas as a file. `images` maps each kept image an image layer shows to its bytes, base64; `fonts` are the typefaces it draws in. */
export function writeCanvasFile(name: string, canvasId: string, nodes: readonly CanvasNode[], images: Readonly<Record<string, string>>, fonts: readonly CanvasFontData[] = []): string {
  const layers = nodes.map((node) => (node.parentId === canvasId ? { ...node, parentId: ROOT } : node));
  return JSON.stringify({ format: FORMAT, version: VERSION, name, nodes: layers, images, fonts });
}

/** The kept images layers show, by file name. */
export function imagesShown(nodes: Iterable<CanvasNode>): string[] {
  const files = new Set<string>();
  for (const node of nodes) {
    const file = node.src ? assetFileOf(node.src) : null;
    if (file) files.add(file);
  }
  return [...files];
}

export interface OpenedCanvasFile {
  /** The canvas's name when it was saved, or null when the file has none. */
  name: string | null;
  nodes: CanvasNode[];
  /** Images by file name, base64. Their names are only claims until their bytes are hashed. */
  images: Record<string, string>;
  /** The typefaces the canvas drew in when it was saved. Their files, too, are only claims until their bytes are checked. */
  fonts: CanvasFontData[];
  /** Layers that could not be read, or that lost what they belong to. */
  dropped: number;
}

/** A canvas file's layers, placed in canvas `canvasId`. Throws a CanvasFileError a person can read. */
export function readCanvasFile(content: string, canvasId: string): OpenedCanvasFile {
  const file = parseHead(content);
  const raw = file.nodes.slice(0, CANVAS_LIMITS.layers);
  const read = new Map<string, CanvasNode>();
  for (const value of raw) {
    const parsed = CanvasNodeSchema.safeParse(placedIn(value, canvasId));
    if (parsed.success && !read.has(parsed.data.id) && parsed.data.id !== canvasId) read.set(parsed.data.id, cleanNode(parsed.data));
  }
  const nodes = rooted(read, canvasId);
  const shown = new Set(imagesShown(nodes));
  const images = Object.fromEntries(Object.entries(file.images).filter(([name, data]) => shown.has(name) && isAssetFile(name) && base64.test(data)));
  const fonts = file.fonts.filter(isFontData).slice(0, FONT_LIMITS.faces);
  return { name: file.name, nodes, images, fonts, dropped: file.nodes.length - nodes.length };
}

/** A typeface file as a canvas file carries it: a face that can be drawn, and its bytes. */
function isFontData(value: unknown): value is CanvasFontData {
  const data = (value as { data?: unknown } | null)?.data;
  return isFontFace(value) && typeof data === "string" && data.length <= FONT_LIMITS.base64 && base64.test(data);
}

/** Image layers pointed at kept images under new names, such as once their bytes are hashed. */
export function renameImages(nodes: readonly CanvasNode[], names: ReadonlyMap<string, string | null>): CanvasNode[] {
  return nodes.map((node) => {
    const file = node.src ? assetFileOf(node.src) : null;
    if (!file || !names.has(file)) return node;
    const renamed = names.get(file);
    if (renamed) return { ...node, src: ASSET_PREFIX + renamed };
    const { src: _missing, ...rest } = node;
    return rest;
  });
}

/** A file name for the canvas: its name without characters folders or other systems refuse. */
export function canvasFileName(name: string): string {
  const safe = name
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${safe || "Canvas"}.${CANVAS_FILE_EXTENSION}`;
}

interface FileHead {
  name: string | null;
  nodes: unknown[];
  images: Record<string, string>;
  fonts: unknown[];
}

function parseHead(content: string): FileHead {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new CanvasFileError("This file isn't an OpenOrc canvas.");
  }
  const file = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const version = file["version"];
  if (file["format"] !== FORMAT || typeof version !== "number") throw new CanvasFileError("This file isn't an OpenOrc canvas.");
  if (version > VERSION) throw new CanvasFileError("This canvas was saved by a newer OpenOrc. Update OpenOrc to open it.");
  if (!Array.isArray(file["nodes"])) throw new CanvasFileError("This canvas file is damaged.");
  const images = file["images"] && typeof file["images"] === "object" ? (file["images"] as Record<string, unknown>) : {};
  const name = typeof file["name"] === "string" ? file["name"].trim().slice(0, CANVAS_LIMITS.name) : "";
  return {
    name: name || null,
    nodes: file["nodes"],
    images: Object.fromEntries(Object.entries(images).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    fonts: Array.isArray(file["fonts"]) ? file["fonts"] : [],
  };
}

function placedIn(value: unknown, canvasId: string): unknown {
  if (!value || typeof value !== "object") return value;
  const node = value as Record<string, unknown>;
  return node["parentId"] === ROOT ? { ...node, parentId: canvasId } : node;
}

/**
 * Only layers that reach the canvas through their parents stay, so a damaged file never leaves a layer hanging off
 * nothing or a loop of layers inside each other. Connectors sit on the canvas and stay only while what they join does.
 */
function rooted(read: ReadonlyMap<string, CanvasNode>, canvasId: string): CanvasNode[] {
  const reaches = new Map<string, boolean>();
  for (const id of read.keys()) if (!reaches.has(id)) walkUp(id, read, canvasId, reaches);
  const kept = [...read.values()].filter((node) => reaches.get(node.id) && (node.type !== "connector" || node.parentId === canvasId));
  const ids = new Set(kept.map((node) => node.id));
  return kept.filter((node) => !node.connector || [node.connector.from, node.connector.to].every((end) => !("id" in end) || ids.has(end.id)));
}

/** Follows parents up from `start` until the canvas, a missing parent, a loop or a layer already settled, and settles the way. */
function walkUp(start: string, read: ReadonlyMap<string, CanvasNode>, canvasId: string, reaches: Map<string, boolean>): void {
  const way: string[] = [];
  const onWay = new Set<string>();
  let id = start;
  let result = false;
  for (;;) {
    const known = reaches.get(id);
    if (known !== undefined || onWay.has(id)) {
      result = known ?? false;
      break;
    }
    way.push(id);
    onWay.add(id);
    const parent = read.get(id)!.parentId;
    if (parent === canvasId || !read.has(parent)) {
      result = parent === canvasId;
      break;
    }
    id = parent;
  }
  for (const member of way) reaches.set(member, result);
}
