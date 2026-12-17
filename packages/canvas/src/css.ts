import type { CanvasStyle } from "@openorc/protocol";

/** Properties React writes without a unit. For every other property a number means pixels. */
const unitless = new Set([
  "animationIterationCount",
  "aspectRatio",
  "columnCount",
  "flex",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "gridColumn",
  "gridColumnEnd",
  "gridColumnStart",
  "gridRow",
  "gridRowEnd",
  "gridRowStart",
  "lineClamp",
  "lineHeight",
  "opacity",
  "order",
  "orphans",
  "scale",
  "tabSize",
  "widows",
  "zIndex",
  "zoom",
  "fillOpacity",
  "floodOpacity",
  "stopOpacity",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth",
  "WebkitLineClamp",
]);

export function isUnitless(property: string): boolean {
  return unitless.has(property) || property.startsWith("--");
}

export function cssValue(property: string, value: string | number): string {
  if (typeof value === "string") return value;
  return isUnitless(property) ? String(round(value)) : `${round(value)}px`;
}

export function kebab(property: string): string {
  if (property.startsWith("--")) return property;
  return property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^ms-/, "-ms-");
}

export function camel(property: string): string {
  if (property.startsWith("--")) return property;
  return property
    .toLowerCase()
    .replace(/^-ms-/, "ms-")
    .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Declarations for a style attribute: `width: 320px; display: flex`. */
export function toCss(style: CanvasStyle): string {
  return Object.entries(style)
    .map(([property, value]) => `${kebab(property)}: ${cssValue(property, value)}`)
    .join("; ");
}

/** Reads a style attribute. Pixel lengths become numbers so controls can edit them; everything else keeps its text. */
export function parseStyle(text: string): CanvasStyle {
  const style: CanvasStyle = {};
  for (const declaration of splitOutside(text, ";")) {
    const colon = declaration.indexOf(":");
    if (colon <= 0) continue;
    const property = camel(declaration.slice(0, colon).trim());
    const value = declaration
      .slice(colon + 1)
      .replace(/!important\s*$/i, "")
      .trim();
    if (property && value) style[property] = normalizeValue(property, value);
  }
  return style;
}

export function normalizeValue(property: string, raw: string | number): string | number {
  if (typeof raw === "number") return raw;
  const value = raw.trim();
  if (isUnitless(property)) return /^-?\d*\.?\d+$/.test(value) ? Number(value) : value;
  const pixels = /^(-?\d*\.?\d+)(px)?$/i.exec(value);
  return pixels ? Number(pixels[1]) : value;
}

/** A pixel length from a style value, or undefined when it is not one (auto, 50%, a calc). */
export function pixels(value: string | number | undefined): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return undefined;
  const match = /^(-?\d*\.?\d+)px$/i.exec(value.trim());
  return match ? Number(match[1]) : undefined;
}

/** One url(): its address in double quotes, in single quotes, or bare. */
const urlCall = /url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^"'\\()\s]*))\s*\)/gi;
/** What names an image any other way: a function that takes one, or an escape, which can spell any function. */
const otherImageForm = /(?:url|src|image|image-set|cross-fade|element)\(|\\/i;

/**
 * A CSS value with each url() in it replaced by what `drawn` gives for its address and its text as written. Null when
 * the value may name an image in a form not read here, such as image-set("…") or an escaped function name: what
 * cannot be read cannot be checked, so the caller drops the value.
 */
export function mapImages(value: string, drawn: (address: string, written: string) => string): string | null {
  if (!value.includes("(")) return value;
  if (otherImageForm.test(value.replace(urlCall, ""))) return null;
  return value.replace(urlCall, (written: string, double?: string, single?: string, bare?: string) => drawn(double ?? single ?? bare ?? "", written));
}

/** Splits on a separator that is not inside parentheses or quotes, so url(data:...;base64) survives. */
export function splitOutside(text: string, separator: string): string[] {
  const parts: string[] = [];
  const state = { depth: 0, quote: null as string | null };
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (step(state, text, i) && text[i] === separator) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Moves the scan past one character; true when that character sits outside parentheses and quotes. */
function step(state: { depth: number; quote: string | null }, text: string, i: number): boolean {
  const char = text[i];
  if (state.quote) {
    if (char === state.quote && text[i - 1] !== "\\") state.quote = null;
    return false;
  }
  if (char === '"' || char === "'") state.quote = char;
  else if (char === "(") state.depth++;
  else if (char === ")") state.depth = Math.max(0, state.depth - 1);
  else return state.depth === 0;
  return false;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
