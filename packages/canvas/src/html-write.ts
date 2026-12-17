import { toCss } from "./css.js";
import { childlessTags, voidTags } from "./html-read.js";
import type { CanvasNode, CanvasStyle } from "@openorc/protocol";
import { tagOf } from "./model.js";
import { defaultName } from "./names.js";
import { inlineElement } from "./richtext.js";
import type { DocStore } from "./store.js";
import { scopeSvgIds } from "./svg.js";

export interface HtmlOptions {
  /** Adds data-id to every element so an agent can point back at layers. */
  ids?: boolean;
  /**
   * Maps a stored image source to the one the code should use, such as a file path for an asset. Null when it cannot be
   * drawn: the image's place shows its description instead, as the canvas shows an image on the web.
   */
  src?: (src: string) => string | null;
  /** Two-space indentation, one element per line. */
  pretty?: boolean;
  /** Keeps where layers sit on the canvas (position, left, top), as a read of the canvas shows them. Code leaves them out. */
  placement?: boolean;
}

/** The code for some subtrees. Connectors are drawing, not code, and are left out. */
export function toHtml(store: DocStore, rootIds: readonly string[], options: HtmlOptions = {}): string {
  const newline = options.pretty ? "\n" : "";
  const indent = (depth: number) => (options.pretty ? "  ".repeat(depth) : "");

  const element = (node: CanvasNode, depth: number): string => {
    const tag = tagOf(node);
    const attributes = attributesOf(store, node, tag, options);
    // Scoped after the attributes go in, so references in them, such as aria-labelledby, follow the ids.
    if (node.type === "svg") return indent(depth) + scopeSvgIds((node.svg ?? "<svg></svg>").replace(/^<svg\b/i, `<svg${attributes}`), node.id);
    if (node.type === "image") return indent(depth) + imageHtml(node, attributes, options);
    if (voidTags.has(tag)) return `${indent(depth)}<${tag}${attributes}>`;
    if (childlessTags.has(tag)) return `${indent(depth)}<${tag}${attributes}>${tag === "textarea" ? escapeText(node.attrs?.["value"] ?? "") : ""}</${tag}>`;
    if (node.type === "text") return `${indent(depth)}<${tag}${attributes}>${textHtml(node)}</${tag}>`;
    const children = store
      .children(node.id)
      .map((id) => store.get(id)!)
      .filter((child) => child.type !== "connector")
      .map((child) => element(child, depth + 1));
    if (!children.length) return `${indent(depth)}<${tag}${attributes}></${tag}>`;
    return `${indent(depth)}<${tag}${attributes}>${newline}${children.join(newline)}${newline}${indent(depth)}</${tag}>`;
  };

  return rootIds
    .map((id) => store.get(id))
    .filter((node): node is CanvasNode => node !== undefined && node.type !== "connector")
    .map((node) => element(node, 0))
    .join(newline);
}

function imageHtml(node: CanvasNode, attributes: string, options: HtmlOptions): string {
  const src = options.src ? options.src(node.src ?? "") : (node.src ?? "");
  if (src === null) return `<div data-image-elsewhere=""${attributes}>${escapeText(node.attrs?.["alt"] || node.name)}</div>`;
  return `<img${attribute("src", src)}${attributes}>`;
}

function attributesOf(store: DocStore, node: CanvasNode, tag: string, options: HtmlOptions): string {
  const style = options.placement ? node.style : codeStyle(store, node);
  // A textarea's value is written as its content.
  const attrs = Object.entries(node.attrs ?? {}).filter(([name]) => tag !== "textarea" || name !== "value");
  return [
    options.ids ? attribute("data-id", node.id) : "",
    node.name && node.name !== defaultName(node) ? attribute("data-name", node.name) : "",
    node.note ? attribute("data-note", node.note) : "",
    ...attrs.map(([name, value]) => attribute(name, value)),
    node.hidden ? " hidden" : "",
    Object.keys(style).length ? attribute("style", toCss(style)) : "",
  ].join("");
}

/** A text layer's content: line breaks as br, and each formatted run as its inline element. */
function textHtml(node: CanvasNode): string {
  const lines = (text: string) => escapeText(text).replaceAll("\n", "<br>");
  if (!node.spans) return lines(node.text ?? "");
  return node.spans
    .map((span) => {
      const element = inlineElement(span);
      if (!element) return lines(span.text);
      const attributes = (span.href ? attribute("href", span.href) : "") + (element.style ? attribute("style", toCss(element.style)) : "");
      return `<${element.tag}${attributes}>${lines(span.text)}</${element.tag}>`;
    })
    .join("");
}

/**
 * The style a layer's code carries. A layer directly on the canvas leaves off its canvas placement (position, left,
 * top), which is where it is drawn, not part of its code. The canvas still places the absolute layers inside it against
 * it, so it stays positioned, as relative, when it holds any.
 */
export function codeStyle(store: DocStore, node: CanvasNode): CanvasStyle {
  if (node.parentId !== store.rootId) return node.style;
  const { position: _position, left: _left, top: _top, ...rest } = node.style;
  return holdsAbsolute(store, node.id) ? { position: "relative", ...rest } : rest;
}

/** Whether absolute layers inside a layer are placed against it: it holds one directly, or through static layers between. */
export function holdsAbsolute(store: DocStore, id: string): boolean {
  return store.children(id).some((child) => {
    const node = store.get(child)!;
    const position = node.style["position"];
    return position === "absolute" || ((position === undefined || position === "static") && holdsAbsolute(store, child));
  });
}

function attribute(name: string, value: string): string {
  return ` ${name}="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;
}

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
