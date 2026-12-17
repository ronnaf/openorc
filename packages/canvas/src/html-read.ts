import { parse, HTMLElement, TextNode, type Node as HtmlNode } from "node-html-parser";
import { parseStyle } from "./css.js";
import { newId } from "./ids.js";
import type { CanvasNode, CanvasNodeType, CanvasStyle, CanvasTextSpan } from "@openorc/protocol";
import { tagOf } from "./model.js";
import { capitalize, tagNames, textName } from "./names.js";
import { generateNKeysBetween } from "./order.js";
import { collapseWhitespace, innerFormat, richText, type RichText, type RunFormat } from "./richtext.js";
import { sanitizeSvg } from "./svg.js";

/** Elements dropped with everything inside them. */
export const droppedTags = new Set(["script", "style", "noscript", "template", "iframe", "object", "embed", "link", "meta", "title", "head", "base", "canvas", "audio", "video"]);
/** Wrappers whose children are read in their place. */
const transparentTags = new Set(["html", "body"]);
/** Phrasing elements folded into the text of the element that holds them. */
const inlineTags = new Set(["span", "b", "strong", "i", "em", "a", "br", "small", "code", "mark", "u", "s", "del", "sub", "sup", "abbr", "kbd", "time", "label", "q", "cite"]);
/** Displays that lay out each child element as its own item. */
const itemDisplays = new Set(["flex", "inline-flex", "grid", "inline-grid"]);
/** Elements HTML writes without a closing tag, since they never hold content. */
export const voidTags = new Set(["img", "input", "hr", "br", "wbr"]);
/** Elements whose content never becomes layers: void elements, and form fields whose content is their value or options. */
export const childlessTags = new Set([...voidTags, "textarea", "select"]);
/** Attributes that carry meaning into code. Everything else, including event handlers, is dropped. */
const keptAttributes = new Set(["alt", "placeholder", "type", "value", "href", "title", "role", "name", "for", "rows", "disabled", "checked", "target"]);
/** URL schemes a link may keep. Others, such as javascript: and data:, are dropped. */
const safeSchemes = new Set(["http", "https", "mailto", "tel"]);

/** Deeper than any design nests. HTML past it is refused, as reading, writing and drawing layers all walk them by recursion. */
const MAX_DEPTH = 200;

export interface ImportResult {
  /** Parents before children, ready to apply as put ops. */
  nodes: CanvasNode[];
  roots: string[];
  warnings: string[];
  /** Elements that carry a data-id, as a canvas read writes it, by new layer id: the id each was read from. */
  ids: { id: string; ref: string }[];
}

/**
 * Turns HTML with inline styles into layers under `parentId`. The roots take keys between `after` and `before`. Throws
 * with the reason when the HTML nests too deep to be layers.
 */
export function fromHtml(html: string, parentId: string, options: { after?: string | null; before?: string | null } = {}): ImportResult {
  const warnings = new Set<string>();
  const nodes: CanvasNode[] = [];
  const ids: ImportResult["ids"] = [];
  // A textarea's content is plain text, as browsers read it; a pre's is markup like any other element's.
  const document = parse(html, { comment: false, lowerCaseTagName: false, blockTextElements: { script: true, style: true, noscript: true, textarea: true } });
  if (nestsPast(document, MAX_DEPTH)) throw new Error(`This HTML nests more than ${MAX_DEPTH} elements deep, which a canvas doesn't hold. Write it with fewer wrappers.`);

  const visit = (element: HTMLElement, parent: string, index: string): void => {
    const node = toNode(element, parent, index, warnings);
    const note = element.attributes["data-note"]?.trim();
    if (note) node.note = note;
    const written = element.attributes["data-id"]?.trim();
    if (written) ids.push({ id: node.id, ref: written });
    nodes.push(node);
    if (node.type !== "frame" || childlessTags.has(tagOf(node))) return;
    const children = contentOf(element);
    const keys = generateNKeysBetween(null, null, children.length);
    children.forEach((child, i) => {
      if (child instanceof HTMLElement) visit(child, node.id, keys[i]!);
      else nodes.push(textNode(child, node.id, keys[i]!));
    });
  };

  const roots = contentOf(document);
  const keys = generateNKeysBetween(options.after ?? null, options.before ?? null, roots.length);
  const rootIds: string[] = [];
  roots.forEach((root, i) => {
    const count = nodes.length;
    if (root instanceof HTMLElement) visit(root, parentId, keys[i]!);
    else nodes.push(textNode(root, parentId, keys[i]!));
    rootIds.push(nodes[count]!.id);
  });
  return { nodes, roots: rootIds, warnings: [...warnings], ids };
}

/** Whether any element sits more than `limit` elements deep. Walks without recursion, so no depth is too much to measure. */
function nestsPast(root: HTMLElement, limit: number): boolean {
  const waiting: { element: HTMLElement; depth: number }[] = [{ element: root, depth: 0 }];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    if (next.depth > limit) return true;
    for (const child of next.element.childNodes) if (child instanceof HTMLElement) waiting.push({ element: child, depth: next.depth + 1 });
  }
  return false;
}

/** An element's children as layers to create: elements, plus text runs worth keeping. Dropped and transparent tags are resolved here. */
function contentOf(element: HTMLElement): (HTMLElement | string)[] {
  const out: (HTMLElement | string)[] = [];
  for (const child of element.childNodes) {
    if (child instanceof TextNode) {
      const text = collapse(child.text);
      if (text) out.push(text);
      continue;
    }
    if (!(child instanceof HTMLElement)) continue;
    const tag = child.rawTagName?.toLowerCase();
    if (!tag || droppedTags.has(tag)) continue;
    if (transparentTags.has(tag)) out.push(...contentOf(child));
    else out.push(child);
  }
  return out;
}

type LayerBase = Pick<CanvasNode, "id" | "parentId" | "index" | "style" | "attrs" | "hidden">;

/** What every layer read from an element carries: its place, its inline style, and the attributes code keeps. */
function readBase(element: HTMLElement, tag: string, parentId: string, index: string, warnings: Set<string>): { attributes: Record<string, string>; base: LayerBase } {
  // A textarea's content is its value: the canvas draws it, and code writes it back as content.
  const attributes = tag === "textarea" && element.text ? { ...element.attributes, value: element.text } : element.attributes;
  if (attributes["class"]) warnings.add("Class attributes were ignored. Put styles in style attributes.");
  const style = parseStyle(attributes["style"] ?? "");
  return { attributes, base: { id: newId(), parentId, index, style, ...optionalAttrs(attributes), ...(attributes["hidden"] !== undefined ? { hidden: true } : {}) } };
}

/** An svg or an image as its layer, sized by its width and height attributes where its style leaves them out. */
function mediaNode(element: HTMLElement, tag: "svg" | "img", attributes: Record<string, string>, base: LayerBase): CanvasNode {
  const style = sizeFromAttributes(attributes, base.style);
  if (tag === "svg") return { ...base, style, type: "svg", name: attributes["data-name"] ?? tagNames["svg"]!, svg: sanitizeSvg(element.toString()) };
  return { ...base, style, type: "image", name: attributes["data-name"] ?? attributes["alt"] ?? tagNames["img"]!, src: attributes["src"] ?? "" };
}

function toNode(element: HTMLElement, parentId: string, index: string, warnings: Set<string>): CanvasNode {
  const tag = element.rawTagName.toLowerCase();
  const { attributes, base } = readBase(element, tag, parentId, index, warnings);
  if (tag === "svg" || tag === "img") return mediaNode(element, tag, attributes, base);
  const type: CanvasNodeType = !childlessTags.has(tag) && isTextOnly(element) ? "text" : "frame";
  const node: CanvasNode = { ...base, type, name: attributes["data-name"] ?? attributes["aria-label"] ?? "" };
  if (type === "text") return withContent(node, element, tag, warnings);
  node.name ||= tagNames[tag] ?? capitalize(tag);
  if (tag !== "div") node.tag = tag;
  return node;
}

function withContent(node: CanvasNode, element: HTMLElement, tag: string, warnings: Set<string>): CanvasNode {
  const content = readContent(element, tag === "pre", warnings);
  node.text = content.text;
  if (content.spans) node.spans = content.spans;
  if (content.style) node.style = { ...node.style, ...content.style };
  node.name ||= textName(node.text);
  if (tag !== "p") node.tag = tag;
  return node;
}

function textNode(text: string, parentId: string, index: string): CanvasNode {
  return { id: newId(), type: "text", parentId, index, name: textName(text), style: {}, tag: "span", text };
}

function optionalAttrs(attributes: Record<string, string>): { attrs?: Record<string, string> } {
  const attrs: Record<string, string> = {};
  for (const [name, value] of Object.entries(attributes)) {
    const kept = keptAttribute(name, value);
    if (kept !== undefined) attrs[name] = kept;
  }
  return Object.keys(attrs).length ? { attrs } : {};
}

/** The value an attribute keeps in a layer's code, or undefined when it is not kept: event handlers never are, and links must be safe. */
export function keptAttribute(name: string, value: string): string | undefined {
  if (!isKeptAttribute(name)) return undefined;
  return name === "href" ? safeHref(value) : value;
}

function isKeptAttribute(name: string): boolean {
  return keptAttributes.has(name) || name.startsWith("aria-");
}

/**
 * A link target as code may keep it: relative, or on a safe scheme, so never javascript:. Browsers ignore tabs and line
 * breaks anywhere in a URL, and spaces and control characters around it, so the scheme is read the same way.
 */
export function safeHref(href: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const url = href.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  return !scheme || safeSchemes.has(scheme) ? url : undefined;
}

/** Width and height attributes fill in for missing style sizes, as they do in a browser. */
function sizeFromAttributes(attributes: Record<string, string>, style: CanvasStyle): CanvasStyle {
  const next = { ...style };
  for (const key of ["width", "height"] as const) {
    const value = attributes[key];
    if (next[key] === undefined && value && /^\d+(\.\d+)?$/.test(value)) next[key] = Number(value);
  }
  return next;
}

/**
 * True when an element holds only text and phrasing markup, so it edits as one text layer. A flex or grid container
 * lays out each child element as its own item, so one with element children never qualifies.
 */
function isTextOnly(element: HTMLElement): boolean {
  return holdsOnlyPhrasing(element) && hasText(element);
}

function holdsOnlyPhrasing(element: HTMLElement): boolean {
  const itemized = laysOutItems(element);
  return element.childNodes.every((child) => {
    if (!(child instanceof HTMLElement)) return true;
    const tag = child.rawTagName.toLowerCase();
    return droppedTags.has(tag) || tag === "br" || (!itemized && inlineTags.has(tag) && holdsOnlyPhrasing(child));
  });
}

function hasText(element: HTMLElement): boolean {
  return element.childNodes.some((child) => (child instanceof HTMLElement ? !droppedTags.has(child.rawTagName.toLowerCase()) && hasText(child) : Boolean(collapse(child.text))));
}

function laysOutItems(element: HTMLElement): boolean {
  const display = parseStyle(element.attributes["style"] ?? "")["display"];
  return typeof display === "string" && itemDisplays.has(display.toLowerCase());
}

/** The text of a text-only element, with the formatting of the inline elements inside it as runs. */
function readContent(element: HTMLElement, preformatted: boolean, warnings: Set<string>): RichText {
  const runs: CanvasTextSpan[] = [];
  const walk = (node: HtmlNode, format: RunFormat) => {
    if (node instanceof TextNode) {
      runs.push({ ...format, text: preformatted ? node.text : node.text.replace(/\s+/g, " ") });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.rawTagName.toLowerCase();
    if (tag === "br") runs.push({ ...format, text: "\n" });
    else if (!droppedTags.has(tag)) {
      if (node.attributes["class"]) warnings.add("Class attributes were ignored. Put styles in style attributes.");
      const href = tag === "a" && node.attributes["href"] ? safeHref(node.attributes["href"]) : undefined;
      const inner = innerFormat(format, tag, parseStyle(node.attributes["style"] ?? ""), href);
      node.childNodes.forEach((child) => walk(child, inner));
    }
  };
  element.childNodes.forEach((child) => walk(child, {}));
  return richText(preformatted ? runs : collapseWhitespace(runs));
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
