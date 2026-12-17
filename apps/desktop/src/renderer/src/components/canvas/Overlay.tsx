import { useLayoutEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { connectorGeometry, connectorStyle, type Point, type Rect } from "@openorc/canvas";
import { layerRect, placedFreely, unionOf } from "../../lib/canvas/commands";
import { dragConnectorEnd, heightKey, resizeLayer, type Handle } from "../../lib/canvas/gestures";
import { useCamera, useCanvasView, useLayoutTick, useViewState, type CanvasView, type Draft } from "../../lib/canvas/view";
import { cn } from "../../lib/cn";

const allHandles: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** The handles a layer resizes from: a text sized by its words only sideways, a layer in a frame's flow from its far sides. */
function handlesFor(view: CanvasView, id: string): Handle[] {
  const node = view.store.get(id);
  if (!node || node.locked || node.type === "connector") return [];
  if (!heightKey(node)) return ["e", "w"];
  return placedFreely(view.store, node) ? allHandles : ["e", "se", "s"];
}

interface Measured {
  boxes: Rect[];
  bounds: Rect | null;
  hover: Rect | null;
  handles: Handle[];
  ends: { from: Point; to: Point } | null;
  draft: Draft | null;
  target: Rect | null;
  size: { text: string; at: Point } | null;
}

function screenPoint(view: CanvasView, point: Point): Point {
  const rect = view.toScreen({ ...point, width: 0, height: 0 });
  return { x: rect.x, y: rect.y };
}

const onScreen = (view: CanvasView, rect: Rect | null) => (rect ? view.toScreen(rect) : null);

function connectorEnds(view: CanvasView, id: string): { from: Point; to: Point } | null {
  const node = view.store.get(id);
  if (!node?.connector || node.locked) return null;
  const geometry = connectorGeometry(node.connector, view.worldRect, connectorStyle(node).strokeWidth);
  return geometry ? { from: screenPoint(view, geometry.from), to: screenPoint(view, geometry.to) } : null;
}

/** The selection on the screen: its boxes, and for one layer its handles and size, or for a connector its ends. */
function measureSelection(view: CanvasView, selection: readonly string[]): Pick<Measured, "boxes" | "bounds" | "handles" | "ends" | "size"> {
  const world = selection.map((id) => layerRect(view, id)).filter((rect): rect is Rect => rect !== null);
  const union = unionOf(world);
  const bounds = onScreen(view, union);
  const measured = { boxes: world.map((rect) => view.toScreen(rect)), bounds, handles: [], ends: null, size: null };
  const id = selection.length === 1 ? selection[0]! : null;
  if (!id || !union || !bounds) return measured;
  if (view.store.get(id)?.type === "connector") return { ...measured, ends: connectorEnds(view, id) };
  const size = { text: `${Math.round(union.width)} × ${Math.round(union.height)}`, at: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height + 8 } };
  return { ...measured, handles: handlesFor(view, id), size };
}

/** Where everything the overlay draws sits on the screen now, measured after the layers drew. */
function measure(view: CanvasView, selection: readonly string[], hover: string | null, draft: Draft | null): Measured {
  const hovered = hover && !selection.includes(hover) ? layerRect(view, hover) : null;
  const target = draft?.kind === "line" && draft.target ? layerRect(view, draft.target) : null;
  return { ...measureSelection(view, selection), hover: onScreen(view, hovered), draft, target: onScreen(view, target) };
}

const place = (rect: Rect) => ({ left: rect.x, top: rect.y, width: rect.width, height: rect.height });

/** Where a handle sits along one side: at its start, its end, or its middle. */
function alongSide(start: number, size: number, atStart: boolean, atEnd: boolean): number {
  if (atStart) return start;
  return atEnd ? start + size : start + size / 2;
}

function handleAt(rect: Rect, handle: Handle): Point {
  return { x: alongSide(rect.x, rect.width, handle.includes("w"), handle.includes("e")), y: alongSide(rect.y, rect.height, handle.includes("n"), handle.includes("s")) };
}

function DraftView({ view, draft }: { view: CanvasView; draft: Draft }) {
  if (draft.kind === "line") {
    const from = screenPoint(view, draft.from);
    const to = screenPoint(view, draft.to);
    return (
      <svg className="canvas-overlay-svg">
        <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} className="canvas-draft-line" />
      </svg>
    );
  }
  return (
    <div
      className={cn(draft.kind === "marquee" ? "canvas-marquee" : "canvas-draft-shape", draft.kind === "shape" && draft.tool === "ellipse" && "rounded-full")}
      style={place(view.toScreen(draft.rect))}
    />
  );
}

/** A press on a handle drags it, and never reaches the layers under it. */
function pressHandle(event: ReactPointerEvent, act: (native: PointerEvent) => void): void {
  if (event.button !== 0) return;
  event.stopPropagation();
  event.preventDefault();
  act(event.nativeEvent);
}

interface HandlesProps {
  view: CanvasView;
  id: string;
  measured: Measured;
  editing: boolean;
  dragging: boolean;
}

/** The one selected layer's handles: a connector's two ends, or the sides and corners a layer resizes from. */
function Handles({ view, id, measured, editing, dragging }: HandlesProps) {
  const { bounds, ends } = measured;
  if (editing) return null;
  if (ends) {
    return (["from", "to"] as const).map((which) => (
      <div
        key={which}
        className="canvas-end"
        style={{ left: ends[which].x, top: ends[which].y }}
        onPointerDown={(event) => pressHandle(event, (native) => dragConnectorEnd(view, native, id, which))}
      />
    ));
  }
  if (!bounds || dragging) return null;
  return measured.handles.map((handle) => {
    const at = handleAt(bounds, handle);
    return (
      <div
        key={handle}
        className="canvas-handle"
        data-handle={handle}
        style={{ left: at.x, top: at.y }}
        onPointerDown={(event) => pressHandle(event, (native) => resizeLayer(view, native, id, handle))}
      />
    );
  });
}

/**
 * What the canvas draws over the design in screen space: the selection with its handles and size, the layer under the
 * pointer, and what is being drawn. It measures the layers after they drew, so it never trails them.
 */
export function Overlay() {
  const view = useCanvasView();
  const camera = useCamera(view);
  const tick = useLayoutTick(view);
  const selection = useViewState(view, (state) => state.selection);
  const hover = useViewState(view, (state) => state.hover);
  const draft = useViewState(view, (state) => state.draft);
  const dragging = useViewState(view, (state) => state.dragging);
  const editing = useViewState(view, (state) => state.editing !== null);
  const [measured, setMeasured] = useState<Measured | null>(null);
  useLayoutEffect(() => setMeasured(measure(view, selection, dragging ? null : hover, draft)), [view, camera, tick, selection, hover, draft, dragging]);
  if (!measured) return null;
  return (
    <div className="canvas-overlay" aria-hidden="true">
      {measured.hover ? <div className="canvas-hover" style={place(measured.hover)} /> : null}
      {measured.boxes.length > 1 ? measured.boxes.map((box, i) => <div key={i} className="canvas-picked" style={place(box)} />) : null}
      {measured.bounds && !measured.ends ? <div className="canvas-selection" style={place(measured.bounds)} /> : null}
      {selection.length === 1 ? <Handles view={view} id={selection[0]!} measured={measured} editing={editing} dragging={dragging} /> : null}
      {measured.size && !editing ? (
        <div className="canvas-size" style={{ left: measured.size.at.x, top: measured.size.at.y }}>
          {measured.size.text}
        </div>
      ) : null}
      {measured.target ? <div className="canvas-target" style={place(measured.target)} /> : null}
      {measured.draft ? <DraftView view={view} draft={measured.draft} /> : null}
    </div>
  );
}
