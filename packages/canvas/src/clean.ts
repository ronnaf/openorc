import type { CanvasNode, CanvasNodePatch, CanvasOp, CanvasTextSpan } from "@openorc/protocol";
import { droppedTags, keptAttribute, safeHref } from "./html-read.js";
import { sanitizeSvg } from "./svg.js";

/** An image a canvas keeps, by the SHA-256 of its bytes. Image layers name it as `asset:<file>`. */
const assetFile = /^[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/;
export const ASSET_PREFIX = "asset:";

const tagPattern = /^[a-z][a-z0-9-]{0,39}$/;
const blockedTags: ReadonlySet<string> = new Set([...droppedTags, "html", "body", "frame", "frameset", "portal"]);
const webImage = /^https?:\/\/[^\s]+$/i;
const inlineImage = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;

export function isAssetFile(name: string): boolean {
  return assetFile.test(name);
}

/** The kept image a source names, or null for any other source. */
export function assetFileOf(src: string): string | null {
  const name = src.startsWith(ASSET_PREFIX) ? src.slice(ASSET_PREFIX.length) : "";
  return isAssetFile(name) ? name : null;
}

/** An element a layer may be: any HTML element but those that load, run or restyle something beyond the layer. */
export function safeTag(tag: string): boolean {
  return tagPattern.test(tag) && !blockedTags.has(tag);
}

/** Image sources a canvas shows: its own kept images, images on the web and inline image data. */
export function safeSrc(src: string): boolean {
  return assetFileOf(src) !== null || webImage.test(src) || inlineImage.test(src);
}

/**
 * A layer as the canvas keeps it, whoever wrote it: windows, agents and imported files alike. Elements that run or
 * load something, event handlers, unsafe links and SVG script are dropped; the rest is kept as written.
 */
export function cleanNode(node: CanvasNode): CanvasNode {
  const clean: CanvasNode = { ...node };
  if (clean.tag !== undefined && !safeTag(clean.tag)) delete clean.tag;
  if (clean.attrs) {
    const attrs = cleanAttrs(clean.attrs);
    if (Object.keys(attrs).length) clean.attrs = attrs;
    else delete clean.attrs;
  }
  if (clean.spans) clean.spans = clean.spans.map(cleanSpan);
  if (clean.src !== undefined && !safeSrc(clean.src)) delete clean.src;
  if (clean.svg !== undefined) clean.svg = sanitizeSvg(clean.svg);
  if (clean.type !== "connector") delete clean.connector;
  return clean;
}

export function cleanPatch(patch: CanvasNodePatch): CanvasNodePatch {
  const clean: CanvasNodePatch = { ...patch };
  if (typeof clean.tag === "string" && !safeTag(clean.tag)) delete clean.tag;
  if (clean.attrs) clean.attrs = cleanAttrPatch(clean.attrs);
  if (clean.spans) clean.spans = clean.spans.map(cleanSpan);
  if (typeof clean.src === "string" && !safeSrc(clean.src)) delete clean.src;
  if (typeof clean.svg === "string") clean.svg = sanitizeSvg(clean.svg);
  return clean;
}

function cleanOp(op: CanvasOp): CanvasOp {
  if (op.op === "put") return { op: "put", node: cleanNode(op.node) };
  if (op.op === "patch") return { op: "patch", id: op.id, patch: cleanPatch(op.patch) };
  return op;
}

export function cleanOps(ops: readonly CanvasOp[]): CanvasOp[] {
  return ops.map(cleanOp);
}

function cleanAttrs(attrs: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) {
    const kept = keptAttribute(name, value);
    if (kept !== undefined) clean[name] = kept;
  }
  return clean;
}

function cleanAttrPatch(attrs: Record<string, string | null>): Record<string, string | null> {
  const clean: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(attrs)) {
    const kept = value === null ? null : keptAttribute(name, value);
    if (kept !== undefined) clean[name] = kept;
  }
  return clean;
}

function cleanSpan(span: CanvasTextSpan): CanvasTextSpan {
  if (span.href === undefined) return span;
  const href = safeHref(span.href);
  const { href: _dropped, ...rest } = span;
  return href === undefined ? rest : { ...rest, href };
}
