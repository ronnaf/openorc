import { ancestors, indexOnTop, newId, pixels, type DocStore, type Point, type Rect } from "@openorc/canvas";
import type { CanvasConnectorEnd, CanvasNode, CanvasOp } from "@openorc/protocol";
import { addLayers, edit, historyPorts, intersects, layerRect, movedBy, placedFreely, selectedRoots } from "./commands";
import type { CanvasTool, CanvasView } from "./view";

/** How far a press travels before it is a drag rather than a click, in screen pixels. */
const DRAG_SLOP = 3;

interface DragHandlers {
  move: (point: Point, event: PointerEvent) => void;
  end: (point: Point, event: PointerEvent) => void;
  /** Escape, or the pointer taken away: what the drag did is taken back. */
  cancel?: () => void;
}

/** Follows the pointer from a press until it lets go, in canvas coordinates. Moves start once it travels past the slop. */
function drag(view: CanvasView, start: PointerEvent, handlers: DragHandlers): void {
  const origin = { x: start.clientX, y: start.clientY };
  let moving = false;
  const at = (event: PointerEvent) => view.toWorld(event.clientX, event.clientY);
  const onMove = (event: PointerEvent) => {
    if (!moving && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < DRAG_SLOP) return;
    moving = true;
    handlers.move(at(event), event);
  };
  const stop = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    view.state.setState({ draft: null, dragging: false });
  };
  const onUp = (event: PointerEvent) => {
    stop();
    handlers.end(at(event), event);
  };
  const onCancel = () => {
    stop();
    handlers.cancel?.();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
}

/** The layer an element draws, when it is part of this canvas. */
export function layerUnder(view: CanvasView, target: EventTarget | null): string | null {
  const element = target instanceof Element ? target.closest("[data-node]") : null;
  const id = element?.getAttribute("data-node") ?? null;
  return id && view.store.has(id) ? id : null;
}

/** The layer under a point of the screen, leaving out some, such as the connector being dragged. */
export function layerAt(view: CanvasView, clientX: number, clientY: number, skip: ReadonlySet<string> = new Set()): string | null {
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    const id = layerUnder(view, element);
    if (id && !skip.has(id)) return id;
  }
  return null;
}

/** From the canvas down to a layer: its top-level layer first, the layer itself last. */
function pathTo(store: DocStore, id: string): string[] {
  return [
    ...ancestors(store, id)
      .map((node) => node.id)
      .reverse(),
    id,
  ];
}

/**
 * The layer a press on `hit` picks. A click picks at the level already selected, so siblings of a selected layer are
 * picked over their frame, and otherwise the top-level layer. A double click goes one level deeper than that; with
 * Command held, the press picks the layer itself. Locked layers, and everything inside them, are not picked.
 */
export function pickLayer(view: CanvasView, hit: string, mode: "click" | "drill" | "deep"): string | null {
  const store = view.store;
  const path = pathTo(store, hit);
  const locked = path.findIndex((id) => store.get(id)?.locked);
  if (locked >= 0) return null;
  if (mode === "deep") return hit;
  const selection = view.selection;
  const parentOf = (id: string) => store.get(id)?.parentId;
  let level = 0;
  for (let i = path.length - 1; i > 0; i--) {
    const id = path[i]!;
    if (selection.some((selected) => selected === id || parentOf(selected) === parentOf(id))) {
      level = i;
      break;
    }
  }
  if (mode === "drill" && selection.includes(path[level]!)) level = Math.min(level + 1, path.length - 1);
  return path[level]!;
}

/** A press with the select tool: picks a layer and drags what is selected, or drags a marquee over the canvas. */
export function pressSelect(view: CanvasView, event: PointerEvent): void {
  const hit = layerUnder(view, event.target);
  const picked = hit ? pickLayer(view, hit, event.metaKey || event.ctrlKey ? "deep" : "click") : null;
  if (!picked) return marquee(view, event);
  const selection = view.selection;
  if (event.shiftKey) {
    view.select(selection.includes(picked) ? selection.filter((id) => id !== picked) : [...selection, picked]);
    return;
  }
  if (!selection.includes(picked)) view.select([picked]);
  moveSelection(view, event);
}

/** Drags the selection: layers placed by their left and top move, and the connectors on them follow. */
function moveSelection(view: CanvasView, event: PointerEvent): void {
  const store = view.store;
  const moving = selectedRoots(view)
    .map((id) => store.get(id)!)
    .filter((node) => !node.locked && (node.connector || placedFreely(store, node)));
  if (!moving.length) return;
  const start = view.toWorld(event.clientX, event.clientY);
  const gesture = view.live.history.beginGesture();
  drag(view, event, {
    move: (point) => {
      view.state.setState({ dragging: true, hover: null });
      const dx = point.x - start.x;
      const dy = point.y - start.y;
      edit(
        view,
        moving.map((node) => moveOp(store, node, dx, dy)),
        gesture,
      );
    },
    end: () => view.live.history.endGesture(gesture),
    cancel: () => view.live.history.cancelGesture(gesture, historyPorts(view)),
  });
}

function moveOp(store: DocStore, node: CanvasNode, dx: number, dy: number): CanvasOp {
  const moved = movedBy(store, node, dx, dy);
  if (moved.connector) return { op: "patch", id: node.id, patch: { connector: moved.connector } };
  return { op: "patch", id: node.id, patch: { style: { left: moved.style["left"]!, top: moved.style["top"]! } } };
}

const normalized = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });

/** Drags a rectangle over the canvas and selects the top-level layers it touches; with Shift, adds them. */
function marquee(view: CanvasView, event: PointerEvent): void {
  const store = view.store;
  const start = view.toWorld(event.clientX, event.clientY);
  const kept = event.shiftKey ? view.selection : [];
  if (!event.shiftKey) view.select([]);
  const candidates = store.children(store.rootId).filter((id) => !store.get(id)?.hidden && !store.get(id)?.locked);
  const rects = new Map(candidates.map((id) => [id, layerRect(view, id)] as const));
  drag(view, event, {
    move: (point) => {
      const rect = normalized(start, point);
      view.state.setState({ draft: { kind: "marquee", rect }, hover: null });
      const touched = candidates.filter((id) => {
        const box = rects.get(id);
        return box ? intersects(box, rect) : false;
      });
      view.select([...new Set([...kept, ...touched])]);
    },
    end: () => {},
  });
}

/** Default sizes of shapes placed with a click instead of drawn. */
const clickSizes: Record<"frame" | "rectangle" | "ellipse", { width: number; height: number }> = {
  frame: { width: 360, height: 240 },
  rectangle: { width: 160, height: 100 },
  ellipse: { width: 120, height: 120 },
};

const shapeLooks: Record<"frame" | "rectangle" | "ellipse", { name: string; style: CanvasNode["style"] }> = {
  frame: { name: "Frame", style: { background: "#ffffff" } },
  rectangle: { name: "Rectangle", style: { background: "#e4e7ec", borderRadius: 8 } },
  ellipse: { name: "Ellipse", style: { background: "#e4e7ec", borderRadius: "50%" } },
};

/** A shape the person drew, or placed with a click at its default size. */
function shapeNode(view: CanvasView, tool: "frame" | "rectangle" | "ellipse", rect: Rect, clicked: boolean): CanvasNode {
  const size = clicked ? clickSizes[tool] : { width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) };
  const look = shapeLooks[tool];
  return {
    id: newId(),
    type: "frame",
    parentId: view.store.rootId,
    index: indexOnTop(view.store, view.store.rootId),
    name: look.name,
    style: { left: Math.round(rect.x), top: Math.round(rect.y), ...size, ...look.style },
  };
}

/** Draws a new shape with a drag, or places one with a click, then selects it and goes back to the select tool. */
export function pressShape(view: CanvasView, event: PointerEvent, tool: "frame" | "rectangle" | "ellipse"): void {
  const start = view.toWorld(event.clientX, event.clientY);
  const square = (point: Point, keep: boolean): Point => {
    if (!keep) return point;
    const side = Math.max(Math.abs(point.x - start.x), Math.abs(point.y - start.y));
    return { x: start.x + Math.sign(point.x - start.x || 1) * side, y: start.y + Math.sign(point.y - start.y || 1) * side };
  };
  let rect: Rect | null = null;
  drag(view, event, {
    move: (point, move) => {
      rect = normalized(start, square(point, move.shiftKey));
      view.state.setState({ draft: { kind: "shape", tool, rect } });
    },
    end: () => {
      const node = shapeNode(view, tool, rect ?? { ...start, width: 0, height: 0 }, rect === null);
      addLayers(view, [node], [node.id]);
      view.setTool("select");
    },
  });
}

/** Places a new text with a click, or a text box as wide as a drag, and starts typing into it. */
export function pressText(view: CanvasView, event: PointerEvent): void {
  const start = view.toWorld(event.clientX, event.clientY);
  let width: number | null = null;
  drag(view, event, {
    move: (point) => {
      width = Math.abs(point.x - start.x);
      view.state.setState({ draft: { kind: "shape", tool: "text", rect: { ...normalized(start, point), height: 24 } } });
    },
    end: () => {
      const store = view.store;
      const style = {
        left: Math.round(start.x),
        top: Math.round(start.y - 12),
        fontSize: 16,
        lineHeight: "24px",
        color: "#111827",
        fontFamily: "Inter, system-ui, sans-serif",
        ...(width ? { width: Math.round(width) } : {}),
      };
      const node: CanvasNode = { id: newId(), type: "text", parentId: store.rootId, index: indexOnTop(store, store.rootId), name: "Text", style, text: "" };
      const gesture = view.live.history.beginGesture();
      addLayers(view, [node], [node.id], gesture);
      view.setTool("select");
      view.state.setState({ editing: { id: node.id, gesture } });
    },
  });
}

/** Where a connector end lands: the layer under the pointer, unless it is the other end's, else the point itself. */
function endAt(view: CanvasView, event: PointerEvent, point: Point, skip: ReadonlySet<string>): CanvasConnectorEnd {
  const hit = layerAt(view, event.clientX, event.clientY, skip);
  const picked = hit ? pickLayer(view, hit, event.metaKey || event.ctrlKey ? "deep" : "click") : null;
  return picked && !skip.has(picked) && view.store.get(picked)?.type !== "connector" ? { id: picked } : { x: Math.round(point.x), y: Math.round(point.y) };
}

function endPoint(view: CanvasView, end: CanvasConnectorEnd): Point {
  if (!("id" in end)) return end;
  const rect = view.worldRect(end.id);
  return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : { x: 0, y: 0 };
}

/** Drags a new connector from a layer or a point to another, then selects it. A click that joins nothing makes nothing. */
export function pressConnector(view: CanvasView, event: PointerEvent): void {
  const start = view.toWorld(event.clientX, event.clientY);
  const from = endAt(view, event, start, new Set());
  const skip = new Set("id" in from ? [from.id] : []);
  let to: CanvasConnectorEnd | null = null;
  drag(view, event, {
    move: (point, move) => {
      to = endAt(view, move, point, skip);
      view.state.setState({ draft: { kind: "line", from: endPoint(view, from), to: point, target: "id" in to ? to.id : null } });
    },
    end: () => {
      view.setTool("select");
      if (!to) return;
      const store = view.store;
      const node: CanvasNode = {
        id: newId(),
        type: "connector",
        parentId: store.rootId,
        index: indexOnTop(store, store.rootId),
        name: "Connector",
        style: {},
        connector: { from, to, route: "elbow", start: "none", end: "arrow" },
      };
      addLayers(view, [node], [node.id]);
    },
  });
}

/** Drags one end of a selected connector onto another layer, or off to a point. */
export function dragConnectorEnd(view: CanvasView, event: PointerEvent, id: string, which: "from" | "to"): void {
  const node = view.store.get(id);
  if (!node?.connector || node.locked) return;
  const other = node.connector[which === "from" ? "to" : "from"];
  const skip = new Set([id, ...("id" in other ? [other.id] : [])]);
  const gesture = view.live.history.beginGesture();
  drag(view, event, {
    move: (point, move) => {
      const current = view.store.get(id)?.connector;
      if (!current) return;
      const end = endAt(view, move, point, skip);
      view.state.setState({ dragging: true, draft: { kind: "line", from: point, to: point, target: "id" in end ? end.id : null } });
      edit(view, [{ op: "patch", id, patch: { connector: { ...current, [which]: end } } }], gesture);
    },
    end: () => view.live.history.endGesture(gesture),
    cancel: () => view.live.history.cancelGesture(gesture, historyPorts(view)),
  });
}

export type Handle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

/** The style key a layer's height lives in: a fixed height, or the least height a box grows from. Null where its content sets it. */
export function heightKey(node: CanvasNode): "height" | "minHeight" | null {
  if (node.style["height"] !== undefined) return "height";
  if (node.style["minHeight"] !== undefined) return "minHeight";
  return node.type === "text" ? null : "height";
}

function resizedRect(rect: Rect, handle: Handle, dx: number, dy: number, keepRatio: boolean): Rect {
  let { x, y, width, height } = rect;
  if (handle.includes("e")) width = Math.max(1, rect.width + dx);
  if (handle.includes("w")) width = Math.max(1, rect.width - dx);
  if (handle.includes("s")) height = Math.max(1, rect.height + dy);
  if (handle.includes("n")) height = Math.max(1, rect.height - dy);
  if (keepRatio && handle.length === 2) {
    const ratio = rect.width / Math.max(rect.height, 1);
    if (width / ratio > height) height = width / ratio;
    else width = height * ratio;
  }
  if (handle.includes("w")) x = rect.x + rect.width - width;
  if (handle.includes("n")) y = rect.y + rect.height - height;
  return { x, y, width, height };
}

/** Resizes one layer from a handle. Corners of an image, or any corner with Shift, keep its proportions. */
export function resizeLayer(view: CanvasView, event: PointerEvent, id: string, handle: Handle): void {
  const store = view.store;
  const node = store.get(id);
  const drawn = view.worldRect(id);
  if (!node || node.locked || !drawn) return;
  const free = placedFreely(store, node);
  const placed = { x: pixels(node.style["left"]) ?? 0, y: pixels(node.style["top"]) ?? 0 };
  const rect = { ...placed, width: drawn.width, height: drawn.height };
  const start = view.toWorld(event.clientX, event.clientY);
  const tall = heightKey(node);
  const gesture = view.live.history.beginGesture();
  drag(view, event, {
    move: (point, move) => {
      view.state.setState({ dragging: true });
      const next = resizedRect(rect, handle, point.x - start.x, point.y - start.y, move.shiftKey || node.type === "image");
      const style: Record<string, number> = { width: Math.round(next.width) };
      if (tall && /[ns]/.test(handle)) style[tall] = Math.round(next.height);
      if (free) Object.assign(style, { left: Math.round(next.x), top: Math.round(next.y) });
      edit(view, [{ op: "patch", id, patch: { style } }], gesture);
    },
    end: () => view.live.history.endGesture(gesture),
    cancel: () => view.live.history.cancelGesture(gesture, historyPorts(view)),
  });
}

/** Pans the view while the pointer drags. */
export function pressPan(view: CanvasView, event: PointerEvent): void {
  let last = { x: event.clientX, y: event.clientY };
  const onMove = (move: PointerEvent) => {
    view.panBy(move.clientX - last.x, move.clientY - last.y);
    last = { x: move.clientX, y: move.clientY };
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** What a press on the canvas does with each tool. */
export function pressCanvas(view: CanvasView, event: PointerEvent, tool: CanvasTool): void {
  if (tool === "frame" || tool === "rectangle" || tool === "ellipse") return pressShape(view, event, tool);
  if (tool === "text") return pressText(view, event);
  if (tool === "connector") return pressConnector(view, event);
  pressSelect(view, event);
}

/** Scrolling pans; pinching, or scrolling with Command or Control held, zooms about the pointer. */
export function wheel(view: CanvasView, event: WheelEvent): void {
  event.preventDefault();
  const origin = view.viewport?.getBoundingClientRect();
  if (!origin) return;
  if (event.ctrlKey || event.metaKey) {
    view.zoomAt(Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.01)), event.clientX - origin.left, event.clientY - origin.top);
    return;
  }
  const scale = event.deltaMode === 1 ? 16 : 1;
  view.panBy(-event.deltaX * scale, -event.deltaY * scale);
}
