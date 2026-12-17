import type { CanvasFontCategory, CanvasFontFace, CanvasNode, CanvasOp, CanvasStyle, CanvasTextSpan } from "@openorc/protocol";
import { splitOutside } from "./css.js";
import type { DocStore } from "./store.js";
import { outermost } from "./tree.js";

/** The typeface text draws in when nothing sets one: on the canvas, in its pictures and in its files. */
export const CANVAS_FONT = "Inter";

/** Names in a font-family list that mean a generic or system font, never a typeface to load. */
const genericFamilies = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "math",
  "emoji",
  "fangsong",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "-apple-system",
  "blinkmacsystemfont",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);

export function isGenericFamily(name: string): boolean {
  return genericFamilies.has(name.toLowerCase());
}

/** The family names in a CSS font-family list, in order and unquoted. Unresolved var() references are left out. */
export function familyNames(value: string): string[] {
  return splitOutside(value, ",")
    .map((part) =>
      part
        .replace(/^(["'])(.*)\1$/, "$2")
        .replace(/\\(.)/g, "$1")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((name) => name && !name.includes("var("));
}

/** The size in a `font` shorthand, with its line height, which the family list follows. */
const shorthandSize = /(?:^|\s)(?:[\d.]+(?:px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax|cm|mm|in|q)|(?:xx?-|xxx-)?(?:small|large)|medium|larger|smaller)(?:\s*\/\s*[^\s,]+)?\s+(.+)$/i;

/** The families a `font` shorthand names: everything after its size. */
export function shorthandFamilies(value: string): string[] {
  const list = shorthandSize.exec(value.trim())?.[1];
  return list ? familyNames(list) : [];
}

/** Every typeface the layers name, in their own style and in their text runs, generic names left out, each once. */
export function fontFamiliesUsed(nodes: Iterable<CanvasNode>): string[] {
  const names = new Map<string, string>();
  const add = (style: CanvasStyle | undefined) => {
    const family = style?.["fontFamily"];
    const font = style?.["font"];
    const listed = [...(typeof family === "string" ? familyNames(family) : []), ...(typeof font === "string" ? shorthandFamilies(font) : [])];
    for (const name of listed) if (!isGenericFamily(name) && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  };
  for (const node of nodes) {
    add(node.style);
    for (const span of node.spans ?? []) add(span.style);
  }
  return [...names.values()];
}

/** The typeface a font-family value asks for first, generic names skipped. */
export function primaryFamily(value: string): string | null {
  return familyNames(value).find((name) => !isGenericFamily(name)) ?? null;
}

/** A family name as CSS: bare when it is one plain word, quoted otherwise. */
export function cssFamily(name: string): string {
  return /^[A-Za-z][A-Za-z0-9-]*$/.test(name) && !isGenericFamily(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`;
}

/** A `font` shorthand drawing in another family list, everything before its families kept: `600 14px/1.4 Lora` to `600 14px/1.4 "DM Sans", sans-serif`. */
export function shorthandWithFamily(value: string, stack: string): string | null {
  const trimmed = value.trim();
  const families = shorthandSize.exec(trimmed)?.[1];
  return families ? `${trimmed.slice(0, trimmed.length - families.length)}${stack}` : null;
}

/** The family a style names, in `fontFamily` or a `font` shorthand: its first typeface, or its generic family when that is all it names. */
function namedFamily(style: CanvasStyle): string | null {
  const family = style["fontFamily"];
  const font = style["font"];
  const names = [...(typeof family === "string" ? familyNames(family) : []), ...(typeof font === "string" ? shorthandFamilies(font) : [])];
  return names.find((name) => !isGenericFamily(name)) ?? names[0] ?? null;
}

/** The typeface a layer draws in: its own, or the nearest layer's around it that names one, or the canvas's default. */
export function layerFamily(store: DocStore, id: string): string {
  for (let node = store.get(id); node; node = store.get(node.parentId)) {
    const named = namedFamily(node.style);
    if (named) return named;
  }
  return CANVAS_FONT;
}

/**
 * The typefaces layers' text draws in, each once: every text layer inside them and its text runs, or the layer's own
 * when it holds no text. More than one means a font chosen for them would change some of it.
 */
export function familiesIn(store: DocStore, ids: Iterable<string>): string[] {
  const names = new Map<string, string>();
  const add = (family: string | null) => {
    if (family && !names.has(family.toLowerCase())) names.set(family.toLowerCase(), family);
  };
  for (const id of ids) {
    const texts = store.subtree(id).filter((each) => store.get(each)?.type === "text");
    for (const each of texts.length ? texts : [id]) {
      add(layerFamily(store, each));
      for (const span of store.get(each)?.spans ?? []) add(span.style ? namedFamily(span.style) : null);
    }
  }
  return [...names.values()];
}

/** The style changes that draw in `stack`: `fontFamily` set to `family` (null lets it go, to inherit), and any `font` shorthand rewritten. */
function familyPatch(style: CanvasStyle, family: string | null, stack: string): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  if (family !== null || style["fontFamily"] !== undefined) patch["fontFamily"] = family;
  const font = style["font"];
  const rewritten = typeof font === "string" ? shorthandWithFamily(font, stack) : null;
  if (rewritten) patch["font"] = rewritten;
  return patch;
}

/** Text runs that draw in what their layer does, or null when none named a typeface of its own. */
function spansInFamily(spans: readonly CanvasTextSpan[], stack: string): CanvasTextSpan[] | null {
  let changed = false;
  const next = spans.map((span) => {
    const patch = span.style ? familyPatch(span.style, null, stack) : {};
    if (!Object.keys(patch).length) return span;
    changed = true;
    const style = Object.fromEntries(Object.entries({ ...span.style, ...patch }).filter(([, value]) => value !== null)) as CanvasStyle;
    return { ...span, style };
  });
  return changed ? next : null;
}

/**
 * Ops that draw layers, and everything in them, in one typeface: each outermost layer names it, and the layers and text
 * runs inside that named their own let theirs go, so nothing selected keeps another typeface.
 */
export function fontOps(store: DocStore, ids: Iterable<string>, stack: string): CanvasOp[] {
  const ops: CanvasOp[] = [];
  for (const root of outermost(store, ids)) {
    for (const id of store.subtree(root)) {
      const node = store.get(id)!;
      const style = familyPatch(node.style, id === root ? stack : null, stack);
      const spans = node.spans ? spansInFamily(node.spans, stack) : null;
      if (Object.keys(style).length || spans) ops.push({ op: "patch", id, patch: { style, ...(spans ? { spans } : {}) } });
    }
  }
  return ops;
}

/** The generic family each kind of typeface falls back to, as Google's own embed code writes it. */
const categoryGenerics: Record<CanvasFontCategory, string> = { "sans-serif": "sans-serif", serif: "serif", display: "sans-serif", handwriting: "cursive", monospace: "monospace" };

/** A font-family value for a typeface that falls back to the generic family of its kind: `"DM Sans", sans-serif`. */
export function fontStack(family: string, category: CanvasFontCategory): string {
  return `${cssFamily(family)}, ${categoryGenerics[category]}`;
}

/**
 * Whether a face's description can be drawn as it is: a plain family name, a file named by its hash, a weight or a range
 * of them, a style, and letters as a unicode-range lists them. Faces from canvas files pass this before anything uses them.
 */
export function isFontFace(value: unknown): value is CanvasFontFace {
  const face = value as Partial<CanvasFontFace> | null;
  return (
    typeof face?.family === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9 ]{0,99}$/.test(face.family) &&
    typeof face.file === "string" &&
    /^[a-f0-9]{64}\.woff2$/.test(face.file) &&
    typeof face.weight === "string" &&
    /^\d{1,4}(?: \d{1,4})?$/.test(face.weight) &&
    (face.style === "normal" || face.style === "italic") &&
    (face.unicodeRange === null || (typeof face.unicodeRange === "string" && /^[Uu+0-9A-Fa-f?, -]{1,4000}$/.test(face.unicodeRange)))
  );
}
