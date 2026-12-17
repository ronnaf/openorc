import { duplicate, nudge, removeSelection, restackSelection, selectAll, stepHistory, zoomToFit } from "./commands";
import type { CanvasTool, CanvasView } from "./view";

const toolKeys: Record<string, CanvasTool> = { v: "select", f: "frame", r: "rectangle", o: "ellipse", t: "text", x: "connector" };

/** Escape steps back: from a drawing tool to the select tool, from a layer to the frame holding it, then to nothing. */
function escape(view: CanvasView): void {
  if (view.state.getState().tool !== "select") return view.setTool("select");
  const store = view.store;
  const parents = [...new Set(view.selection.map((id) => store.get(id)?.parentId ?? store.rootId))];
  view.select(parents.every((id) => id !== store.rootId) ? parents : []);
}

/** Enter goes into the selection: typing into a text, or picking what a frame holds. */
function enter(view: CanvasView): void {
  const [only, ...rest] = view.selection;
  const node = only ? view.store.get(only) : undefined;
  if (!node || rest.length) return;
  if (node.type === "text" && !node.locked) return view.state.setState({ editing: { id: node.id, gesture: null } });
  const children = view.store.children(node.id);
  if (children.length) view.select(children);
}

/** Shift and a digit frame what is on the canvas: 1 everything, 2 the selection, 0 actual size. */
function zoomKey(view: CanvasView, code: string): boolean {
  if (code === "Digit1") zoomToFit(view);
  else if (code === "Digit2") zoomToFit(view, view.selection);
  else if (code === "Digit0") view.zoomBy(1 / view.getCamera().zoom);
  else return false;
  return true;
}

const arrows: Record<string, [number, number]> = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] };

function commandKey(view: CanvasView, key: string, shift: boolean): boolean {
  if (key === "z") stepHistory(view, shift ? "redo" : "undo");
  else if (key === "y") stepHistory(view, "redo");
  else if (key === "a") selectAll(view);
  else if (key === "d") duplicate(view);
  else if (key === "]") restackSelection(view, "front");
  else if (key === "[") restackSelection(view, "back");
  else return false;
  return true;
}

function plainKey(view: CanvasView, key: string, shift: boolean): boolean {
  const arrow = arrows[key];
  const tool = toolKeys[key];
  if (key === "escape") escape(view);
  else if (key === "backspace" || key === "delete") removeSelection(view);
  else if (key === "enter") enter(view);
  else if (arrow) nudge(view, arrow[0] * (shift ? 10 : 1), arrow[1] * (shift ? 10 : 1));
  else if (tool && !shift) view.setTool(tool);
  else return false;
  return true;
}

/** The canvas's keys, while it has focus and no text is being typed into. Copy, cut and paste arrive as their own events. */
export function canvasKeyDown(view: CanvasView, event: KeyboardEvent): void {
  if (view.state.getState().editing || event.altKey) return;
  const key = event.key.toLowerCase();
  const command = event.metaKey || event.ctrlKey;
  const handled = command ? commandKey(view, key, event.shiftKey) : (event.shiftKey && zoomKey(view, event.code)) || plainKey(view, key, event.shiftKey);
  if (handled) event.preventDefault();
}
