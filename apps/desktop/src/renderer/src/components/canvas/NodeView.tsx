import { createElement, Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { arrowHead, capSize, connectorGeometry, connectorStyle, drawnStyle, drawnValues, imageAddress, sanitizeSvg, scopeSvgIds, tagOf, type DocStore, type Point } from "@openorc/canvas";
import type { CanvasNode, CanvasTextSpan } from "@openorc/protocol";
import { editText } from "../../lib/canvas/text";
import { useCanvasView, useLayoutTick, useViewState, type CanvasView } from "../../lib/canvas/view";

/** Tags the canvas draws as themselves. Any other draws as a div, or a p for text, and keeps its tag in the code. */
const drawnTags = new Set([
  "div",
  "section",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
  "article",
  "ul",
  "ol",
  "li",
  "form",
  "figure",
  "figcaption",
  "blockquote",
  "label",
  "fieldset",
  "button",
  "a",
  "span",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "em",
  "small",
  "code",
  "pre",
  "hr",
  "input",
  "textarea",
]);
const voidTags = new Set(["hr", "input", "textarea"]);

const svgCache = new Map<string, string>();
/**
 * Markup cleaned again where it is drawn, so a layer kept before a cleaning rule existed is held to it too, with its ids
 * scoped to the layer so copies never draw from each other's gradients.
 */
function safeSvg(markup: string, id: string): string {
  let clean = svgCache.get(markup);
  if (clean === undefined) {
    clean = sanitizeSvg(markup);
    if (svgCache.size > 500) svgCache.clear();
    svgCache.set(markup, clean);
  }
  return scopeSvgIds(clean, id);
}

export function useNode(store: DocStore, id: string): CanvasNode | undefined {
  const subscribe = useCallback((listener: () => void) => store.subscribeNode(id, listener), [store, id]);
  return useSyncExternalStore(subscribe, () => store.get(id));
}

export function useChildren(store: DocStore, id: string): readonly string[] {
  const subscribe = useCallback((listener: () => void) => store.subscribeChildren(id, listener), [store, id]);
  return useSyncExternalStore(subscribe, () => store.children(id));
}

function tagFor(node: CanvasNode): string {
  const tag = tagOf(node);
  if (drawnTags.has(tag)) return tag;
  return node.type === "text" ? "p" : "div";
}

/** Line breaks become br, as the code writes them. */
function lines(text: string): ReactNode[] {
  return text.split("\n").flatMap((part, i) => (i === 0 ? [part] : [<br key={i} />, part]));
}

/** Rich text draws each formatted run as a styled span, and links as a. */
function textContent(node: CanvasNode): ReactNode {
  if (!node.spans) return lines(node.text ?? "");
  return node.spans.map((span: CanvasTextSpan, i) =>
    span.style || span.href ? (
      createElement(span.href ? "a" : "span", { key: i, style: span.style && (drawnValues(span.style) as CSSProperties) }, lines(span.text))
    ) : (
      <Fragment key={i}>{lines(span.text)}</Fragment>
    ),
  );
}

/**
 * One layer as the element it is. Each view listens to its own layer and child list only, so an edit draws again exactly
 * what it changed. Nothing in a design acts: links go nowhere, buttons press nothing and fields take no typing.
 */
export const NodeView = memo(function NodeView({ id }: { id: string }) {
  const view = useCanvasView();
  const node = useNode(view.store, id);
  const children = useChildren(view.store, id);
  const editing = useViewState(view, (state) => (state.editing?.id === id ? state.editing : null));
  const register = useCallback((element: HTMLElement | null) => view.register(id, element), [view, id]);
  if (!node) return null;
  if (node.type === "connector") return <ConnectorView node={node} />;
  const style = drawnStyle(node, node.parentId === view.store.rootId) as CSSProperties;
  const common = { "data-node": id, ref: register, style };
  if (node.type === "image") return <ImageView node={node} common={common} />;
  if (node.type === "svg") return <div {...common} data-svg="" dangerouslySetInnerHTML={{ __html: safeSvg(node.svg ?? "", id) }} />;
  if (node.type === "text") return editing ? <TextEditor node={node} style={style} gesture={editing.gesture} /> : createElement(tagFor(node), common, textContent(node));
  const tag = tagFor(node);
  if (voidTags.has(tag)) {
    return createElement(tag, {
      ...common,
      readOnly: true,
      tabIndex: -1,
      placeholder: node.attrs?.["placeholder"],
      type: tag === "input" ? "text" : undefined,
      defaultValue: node.attrs?.["value"],
    });
  }
  return createElement(tag, { ...common, ...(tag === "button" ? { type: "button", tabIndex: -1 } : {}) }, ...children.map((child) => <NodeView key={child} id={child} />));
});

function ImageView({ node, common }: { node: CanvasNode; common: { "data-node": string; ref: (element: HTMLElement | null) => void; style: CSSProperties } }) {
  const src = imageAddress(node.src);
  if (src) return <img {...common} src={src} alt={node.attrs?.["alt"] ?? ""} draggable={false} />;
  return (
    <div {...common} data-image-elsewhere="">
      {node.attrs?.["alt"] || node.name}
    </div>
  );
}

/** Types straight into the text's own element, so it keeps its exact font, size and wrapping while it changes. */
function TextEditor({ node, style, gesture }: { node: CanvasNode; style: CSSProperties; gesture: string | null }) {
  const view = useCanvasView();
  const ref = useRef<HTMLElement | null>(null);
  // Read once: drawing the text again while typing would move the caret.
  const initial = useRef({ node, gesture });
  useEffect(() => {
    const element = ref.current;
    return element ? editText(view, element, initial.current.node, initial.current.gesture ?? undefined) : undefined;
  }, [view]);
  return createElement(tagFor(node), {
    "data-node": node.id,
    ref: (element: HTMLElement | null) => {
      ref.current = element;
      view.register(node.id, element);
    },
    style: { ...style, outline: "none", cursor: "text", minWidth: 1 },
    contentEditable: true,
    suppressContentEditableWarning: true,
    spellCheck: false,
  });
}

/**
 * A connector, measured from the layers it joins as the browser drew them. It draws after every change that may move a
 * layer, in the same frame, so a line never trails the box it follows.
 */
function ConnectorView({ node }: { node: CanvasNode }) {
  const view = useCanvasView();
  const tick = useLayoutTick(view);
  const group = useRef<SVGGElement | null>(null);
  const label = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (group.current) drawConnector(view, node, group.current, label.current);
  }, [view, node, tick]);
  return (
    <>
      <svg className="canvas-connector" data-connector={node.id} aria-hidden="true" style={{ display: node.hidden ? "none" : undefined }}>
        <g ref={group} />
      </svg>
      {node.text ? (
        <div ref={label} className="canvas-connector-label" data-node={node.id}>
          {node.text}
        </div>
      ) : null}
    </>
  );
}

const SVG = "http://www.w3.org/2000/svg";

function svgElement(tag: string, attributes: Record<string, string | number>): SVGElement {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

/** Draws a connector's line, caps and the wide invisible stroke that picks it, and sets its label halfway along. */
function drawConnector(view: CanvasView, node: CanvasNode, group: SVGGElement, label: HTMLDivElement | null): void {
  const connector = node.connector;
  const style = connectorStyle(node);
  const geometry = connector ? connectorGeometry(connector, (id) => view.worldRect(id), style.strokeWidth) : null;
  if (!connector || !geometry) {
    group.replaceChildren();
    if (label) label.style.display = "none";
    return;
  }
  const size = capSize(style.strokeWidth);
  const line = svgElement("path", { d: geometry.d, fill: "none", stroke: style.color, "stroke-width": style.strokeWidth, "stroke-linecap": "round", "stroke-linejoin": "round" });
  if (style.dash) line.setAttribute("stroke-dasharray", style.dash);
  const pick = svgElement("path", { d: geometry.d, fill: "none", stroke: "transparent", "stroke-width": Math.max(12, style.strokeWidth + 10), "data-node": node.id, class: "canvas-connector-pick" });
  const caps = [capShape(connector.start, geometry.from, geometry.fromAngle, size, style.color), capShape(connector.end, geometry.to, geometry.toAngle, size, style.color)];
  group.replaceChildren(line, ...caps.filter((shape): shape is SVGElement => shape !== null), pick);
  if (label) {
    label.style.display = "";
    label.style.left = `${geometry.middle.x}px`;
    label.style.top = `${geometry.middle.y}px`;
  }
}

const points = (list: readonly Point[]) => list.map((point) => `${point.x},${point.y}`).join(" ");

function capShape(kind: "none" | "arrow" | "dot", tip: Point, angle: number, size: number, color: string): SVGElement | null {
  if (kind === "arrow") return svgElement("polygon", { points: points(arrowHead(tip, angle, size)), fill: color });
  if (kind === "dot") return svgElement("circle", { cx: tip.x, cy: tip.y, r: size / 2.5, fill: color });
  return null;
}
