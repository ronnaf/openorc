import { commitPatch, innerFormat, normalizeSpans, parseStyle, toCss, type RunFormat } from "@openorc/canvas";
import type { CanvasNode, CanvasTextSpan } from "@openorc/protocol";
import { edit } from "./commands";
import type { CanvasView } from "./view";

/**
 * Edits a text layer inside its own element, so it keeps its exact look while typing. The browser's own editing does the
 * rest, bold and italic keys included. Escape, Cmd-Enter, a press anywhere else or focus leaving end it and write what
 * changed, three-way against the layer as typing began, so what an agent changed meanwhile stays. Emptied, the layer
 * goes. `gesture` joins the write to the step that made the layer, so undo takes a new text back in one press.
 */
export function editText(view: CanvasView, element: HTMLElement, base: CanvasNode, gesture?: string): () => void {
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    const current = view.store.get(base.id);
    const patch = current ? commitPatch(base, current, withoutTrailingBreak(readRuns(element))) : null;
    if (patch === "delete") edit(view, [{ op: "remove", id: base.id }], gesture);
    else if (patch) edit(view, [{ op: "patch", id: base.id, patch }], gesture);
    if (gesture) view.live.history.endGesture(gesture);
    view.state.setState({ editing: null, selection: patch === "delete" ? [] : [base.id] });
    view.viewport?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      finish();
    } else if (event.key === "Enter") {
      // A new line stays inside the text as a line break instead of starting a block.
      event.preventDefault();
      document.execCommand("insertLineBreak");
    }
  };
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    document.execCommand("insertText", false, (event.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n"));
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!(event.target instanceof Node && element.contains(event.target))) finish();
  };
  writeRuns(element, base.spans ?? [{ text: base.text ?? "" }]);
  element.focus({ preventScroll: true });
  selectAll(element);
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("paste", onPaste);
  element.addEventListener("blur", finish);
  document.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    // Stopped before it ended, as when the layer goes away under it, the typing is let go.
    ended = true;
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("paste", onPaste);
    element.removeEventListener("blur", finish);
    document.removeEventListener("pointerdown", onPointerDown, true);
  };
}

function selectAll(element: HTMLElement): void {
  const range = document.createRange();
  range.selectNodeContents(element);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}

/** Draws runs the way the layer does: formatted runs as styled spans, links as a, line breaks as br. */
function writeRuns(element: HTMLElement, spans: readonly CanvasTextSpan[]): void {
  element.replaceChildren(
    ...spans.map((span) => {
      if (!span.style && !span.href) return lines(span.text);
      const run = document.createElement(span.href ? "a" : "span");
      if (span.href) run.dataset["href"] = span.href;
      if (span.style) run.setAttribute("style", toCss(span.style));
      run.append(lines(span.text));
      return run;
    }),
  );
}

/** The runs drawn in an element, formatting the browser's editing brings in, such as b, included. */
export function readRuns(root: ParentNode): CanvasTextSpan[] {
  const runs: CanvasTextSpan[] = [];
  const walk = (node: Node, format: RunFormat) => {
    // The browser keeps typed spaces visible as no-break spaces.
    if (node instanceof Text) runs.push({ ...format, text: node.data.replaceAll(" ", " ") });
    else if (node instanceof HTMLElement && node.tagName === "BR") runs.push({ ...format, text: "\n" });
    else if (node instanceof HTMLElement) {
      const inner = innerFormat(format, node.tagName.toLowerCase(), parseStyle(node.getAttribute("style") ?? ""), node.dataset["href"]);
      node.childNodes.forEach((child) => walk(child, inner));
    }
  };
  root.childNodes.forEach((child) => walk(child, {}));
  return normalizeSpans(runs);
}

/** The browser keeps an extra line break after a trailing one, so the caret has a line to sit on. */
function withoutTrailingBreak(runs: CanvasTextSpan[]): CanvasTextSpan[] {
  const last = runs.at(-1);
  if (!last?.text.endsWith("\n")) return runs;
  return [...runs.slice(0, -1), { ...last, text: last.text.slice(0, -1) }];
}

function lines(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  text.split("\n").forEach((line, i) => {
    if (i) fragment.append(document.createElement("br"));
    if (line) fragment.append(line);
  });
  return fragment;
}
