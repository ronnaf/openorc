import type { CanvasNode, CanvasNodePatch, CanvasStyle, CanvasTextSpan } from "@openorc/protocol";
import { wordsPatch } from "./names.js";

/** A run's formatting without its text. */
export type RunFormat = Omit<CanvasTextSpan, "text">;

/** A text layer's content: plain text, runs when some carry formatting, and formatting every character shares as a layer style. */
export interface RichText {
  text: string;
  spans?: CanvasTextSpan[];
  style?: CanvasStyle;
}

/** The look of each formatting element, as browsers draw it by default. */
const tagStyles: Record<string, CanvasStyle> = {
  b: { fontWeight: 700 },
  strong: { fontWeight: 700 },
  i: { fontStyle: "italic" },
  em: { fontStyle: "italic" },
  u: { textDecoration: "underline" },
  s: { textDecoration: "line-through" },
  del: { textDecoration: "line-through" },
  code: { fontFamily: "monospace" },
  mark: { backgroundColor: "yellow", color: "black" },
  small: { fontSize: "smaller" },
  sub: { fontSize: "smaller", verticalAlign: "sub" },
  sup: { fontSize: "smaller", verticalAlign: "super" },
};

/** Elements a run exports as when its style is exactly the element's look. */
const semanticTags = ["strong", "em", "code"];

const decorationLines = new Set(["underline", "overline", "line-through"]);

export function plainText(spans: readonly CanvasTextSpan[]): string {
  return spans.map((span) => span.text).join("");
}

export function sameSpans(a: readonly CanvasTextSpan[] | undefined, b: readonly CanvasTextSpan[] | undefined): boolean {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((span, i) => span.text === b[i]!.text && sameFormat(span, b[i]!));
}

/** Drops empty runs and empty formatting, and merges neighbors that look the same. */
export function normalizeSpans(spans: readonly CanvasTextSpan[]): CanvasTextSpan[] {
  const out: CanvasTextSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const run = { text: span.text, ...formatOf(span) };
    const last = out.at(-1);
    if (last && sameFormat(last, run)) out[out.length - 1] = { ...last, text: last.text + run.text };
    else out.push(run);
  }
  return out;
}

/**
 * The content a text layer stores for some runs. Formatting that covers every character becomes a style for the layer,
 * so uniform text stays plain text, and runs drop values the layer's own style, `base`, already gives them.
 */
export function richText(runs: readonly CanvasTextSpan[], base: CanvasStyle = {}): RichText {
  const own = normalizeSpans(runs.map((run) => ({ ...run, style: run.style && omit(run.style, (property, value) => base[property] === value) })));
  const shared = sharedStyle(own);
  const spans = normalizeSpans(own.map((span) => ({ ...span, style: span.style && omit(span.style, (property) => property in shared) })));
  const text = plainText(spans);
  const style = Object.keys(shared).length ? { style: shared } : {};
  return spans.length > 1 || spans[0]?.href ? { text, spans, ...style } : { text, ...style };
}

/**
 * What committing typed runs into a text layer writes, three-way: against the layer as typing began (`base`), so what
 * the typing left alone keeps any newer value the layer has now (`current`), such as an agent's, and what it changed
 * takes the typed value. "delete" when the text was emptied; null when there is nothing to write.
 */
export function commitPatch(base: CanvasNode, current: CanvasNode, runs: readonly CanvasTextSpan[]): CanvasNodePatch | "delete" | null {
  const typed = richText(runs, base.style);
  if (!typed.text.trim()) return "delete";
  const patch: CanvasNodePatch = {};
  const contentChanged = typed.text !== (base.text ?? "") || !sameSpans(typed.spans, base.spans);
  if (contentChanged && typed.text !== current.text) Object.assign(patch, wordsPatch(current, typed.text));
  if (contentChanged && !sameSpans(typed.spans, current.spans)) patch.spans = typed.spans ?? null;
  const style = Object.entries(typed.style ?? {}).filter(([property, value]) => base.style[property] !== value && current.style[property] !== value);
  if (style.length) patch.style = Object.fromEntries(style);
  return Object.keys(patch).length ? patch : null;
}

/** The formatting inside an inline element: what it inherits, then its tag's look, then its own style. A link passes its href down. */
export function innerFormat(outer: RunFormat, tag: string, style: CanvasStyle, href?: string): RunFormat {
  return formatOf({ style: mergeStyles(mergeStyles(outer.style ?? {}, tagStyles[tag] ?? {}), style), href: href ?? outer.href });
}

/**
 * Collapses spaces the way HTML draws them, across run boundaries: runs of spaces become one, spaces next to a line
 * break go, and the ends are trimmed. Expects each run's own whitespace already turned into single spaces.
 */
export function collapseWhitespace(runs: readonly CanvasTextSpan[]): CanvasTextSpan[] {
  const out = runs.map((run) => ({ ...run, text: "" }));
  const state: { previous: string; last: CanvasTextSpan | null } = { previous: "\n", last: null };
  runs.forEach((run, i) => {
    for (const char of run.text) keepChar(state, out[i]!, char);
  });
  for (let i = out.length - 1; i >= 0; i--) {
    out[i]!.text = out[i]!.text.replace(/[ \n]+$/, "");
    if (out[i]!.text) break;
  }
  return normalizeSpans(out);
}

function keepChar(state: { previous: string; last: CanvasTextSpan | null }, run: CanvasTextSpan, char: string): void {
  if (char === " " && (state.previous === " " || state.previous === "\n")) return;
  if (char === "\n" && !state.last) return;
  if (char === "\n" && state.previous === " ") state.last!.text = state.last!.text.slice(0, -1);
  run.text += char;
  state.last = run;
  state.previous = char;
}

/** The element a run exports as: a link, a semantic tag when its style is exactly that tag's look, a styled span, or nothing for plain text. */
export function inlineElement(span: CanvasTextSpan): { tag: string; style?: CanvasStyle } | null {
  if (span.href) return span.style ? { tag: "a", style: span.style } : { tag: "a" };
  if (!span.style) return null;
  const tag = semanticTags.find((name) => sameStyle(tagStyles[name]!, span.style!));
  return tag ? { tag } : { tag: "span", style: span.style };
}

/** The style properties every run sets to the same value. */
function sharedStyle(spans: readonly CanvasTextSpan[]): CanvasStyle {
  const [first, ...rest] = spans;
  if (!first?.style) return {};
  return omit(first.style, (property, value) => rest.some((span) => span.style?.[property] !== value));
}

function omit(style: CanvasStyle, drop: (property: string, value: string | number) => boolean): CanvasStyle {
  return Object.fromEntries(Object.entries(style).filter(([property, value]) => !drop(property, value)));
}

function formatOf(format: RunFormat): RunFormat {
  return {
    ...(format.style && Object.keys(format.style).length ? { style: format.style } : {}),
    ...(format.href ? { href: format.href } : {}),
  };
}

/** Inner properties win, except decoration lines, which add up as CSS draws nested decorations. */
function mergeStyles(outer: CanvasStyle, inner: CanvasStyle): CanvasStyle {
  const merged = { ...outer, ...inner };
  const outerLines = linesOf(outer["textDecoration"]);
  const innerLines = linesOf(inner["textDecoration"]);
  if (outerLines && innerLines) merged["textDecoration"] = [...new Set([...outerLines, ...innerLines])].join(" ");
  return merged;
}

/** The lines of a text decoration made only of line keywords ("underline line-through"), or null. */
function linesOf(value: string | number | undefined): string[] | null {
  if (typeof value !== "string") return null;
  const words = value.trim().split(/\s+/);
  return words.every((word) => decorationLines.has(word)) ? words : null;
}

function sameFormat(a: RunFormat, b: RunFormat): boolean {
  return a.href === b.href && sameStyle(a.style ?? {}, b.style ?? {});
}

function sameStyle(a: CanvasStyle, b: CanvasStyle): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}
