import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { worldCss, type DocStore } from "@openorc/canvas";
import { focusLayer, stepHistory, zoomToFit } from "../../lib/canvas/commands";
import { addImages, copySelection, cutSelection, pasteInto } from "../../lib/canvas/clipboard";
import { registerCanvasHistory } from "../../lib/canvas/focus";
import { watchCanvasFonts } from "../../lib/canvas/fonts";
import { layerUnder, pickLayer, pressCanvas, pressPan, wheel } from "../../lib/canvas/gestures";
import { canvasKeyDown } from "../../lib/canvas/keys";
import { onCanvasLink, takeLinkedLayer } from "../../lib/canvas/links";
import { useLiveCanvas, type LiveCanvas } from "../../lib/canvas/live";
import { CanvasView, CanvasViewContext, useCamera, useCanvasView, useViewState } from "../../lib/canvas/view";
import { cn } from "../../lib/cn";
import { PageCrumbs } from "../PageTitle";
import { PanelBar, PanelNotice } from "../PanelBar";
import { Button, TextButton, Tooltip } from "../ui";
import { useExportCanvas } from "./CanvasList";
import { SelectionBar, ToolRail } from "./CanvasTools";
import { LayerMenu } from "./LayerMenu";
import { ConnectorLabelEditor } from "./ConnectorLabel";
import { NodeView, useChildren } from "./NodeView";
import { Overlay } from "./Overlay";
import "./canvas.css";

/** The reset the design draws on, the same a picture of the canvas draws on. */
const WORLD_CSS = worldCss(".canvas-world");

/** The view's zoom, which frames everything on the canvas when pressed. */
function ZoomButton({ view }: { view: CanvasView }) {
  const { zoom } = useCamera(view);
  return (
    <Tooltip label="Zoom to fit">
      <TextButton tone="muted" className="h-7 px-2 text-sm tabular" onClick={() => zoomToFit(view)}>
        {Math.round(zoom * 100)}%
      </TextButton>
    </Tooltip>
  );
}

const inField = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement);

const GRID = 24;

/**
 * The dotted ground at a zoom. Dots sit GRID units apart at 100%, and zooming doubles or halves that so they stay
 * between GRID and twice GRID pixels apart on screen. The dots that halve the gap fade in as it widens.
 */
function dotGrid(zoom: number): { spacing: number; between: number } {
  const spacing = GRID * zoom * 2 ** Math.ceil(-Math.log2(zoom));
  return { spacing, between: spacing / GRID - 1 };
}

/** Moves the world with the camera, without drawing the layers again. */
function useWorldTransform(view: CanvasView, root: RefObject<HTMLDivElement | null>, world: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    view.viewport = element;
    const apply = () => {
      const { x, y, zoom } = view.getCamera();
      if (world.current) world.current.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
      element.style.setProperty("--canvas-x", `${x}px`);
      element.style.setProperty("--canvas-y", `${y}px`);
      const grid = dotGrid(zoom);
      element.style.setProperty("--canvas-grid", `${grid.spacing}px`);
      element.style.setProperty("--canvas-between", `${grid.between * 100}%`);
    };
    apply();
    const off = view.subscribeCamera(apply);
    if (!view.placed) zoomToFit(view);
    return off;
  }, [view, root, world]);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => wheel(view, event);
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [view, root]);
}

/** Frames the layer a link opened the canvas at: as the editor opens, and as another link to this canvas is opened. */
function useLinkedLayer(view: CanvasView): void {
  useLayoutEffect(() => {
    const show = () => {
      const id = takeLinkedLayer(view.live.canvasId);
      if (id) focusLayer(view, id);
    };
    show();
    return onCanvasLink(show);
  }, [view]);
}

/** Holding Space pans with the pointer, as in every drawing tool. */
function useSpacePan(): [boolean, (event: ReactKeyboardEvent) => boolean, (event: ReactKeyboardEvent) => void] {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const off = () => setHeld(false);
    window.addEventListener("blur", off);
    return () => window.removeEventListener("blur", off);
  }, []);
  const down = (event: ReactKeyboardEvent) => {
    if (event.key !== " ") return false;
    event.preventDefault();
    if (!event.repeat) setHeld(true);
    return true;
  };
  const up = (event: ReactKeyboardEvent) => {
    if (event.key === " ") setHeld(false);
  };
  return [held, down, up];
}

function Viewport({ onProblem }: { onProblem: (message: string | null) => void }) {
  const view = useCanvasView();
  const root = useRef<HTMLDivElement | null>(null);
  const world = useRef<HTMLDivElement | null>(null);
  const roots = useChildren(view.store, view.store.rootId);
  const tool = useViewState(view, (state) => state.tool);
  const [labeling, setLabeling] = useState<string | null>(null);
  const [panning, onSpaceDown, onSpaceUp] = useSpacePan();
  useWorldTransform(view, root, world);
  useLinkedLayer(view);
  useEffect(() => (root.current ? registerCanvasHistory(root.current, (action) => stepHistory(view, action)) : undefined), [view]);

  const onPointerDown = (event: ReactPointerEvent) => {
    const editing = view.state.getState().editing;
    if (editing && event.target instanceof Node && view.elements.get(editing.id)?.contains(event.target)) return;
    if (inField(event.target)) return;
    root.current?.focus({ preventScroll: true });
    if (event.button === 1 || (event.button === 0 && panning)) {
      event.preventDefault();
      return pressPan(view, event.nativeEvent);
    }
    if (event.button !== 0) return;
    event.preventDefault();
    pressCanvas(view, event.nativeEvent, view.state.getState().tool);
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    const state = view.state.getState();
    if (event.buttons || state.dragging || (state.tool !== "select" && state.tool !== "connector")) return;
    const hit = layerUnder(view, event.target);
    const picked = hit ? pickLayer(view, hit, event.metaKey || event.ctrlKey ? "deep" : "click") : null;
    if (state.hover !== picked) view.state.setState({ hover: picked });
  };
  const onDoubleClick = (event: ReactMouseEvent) => {
    const hit = layerUnder(view, event.target);
    if (!hit || view.state.getState().tool !== "select") return;
    if (view.store.get(hit)?.type === "connector") {
      view.select([hit]);
      return setLabeling(hit);
    }
    const picked = pickLayer(view, hit, "drill");
    const node = picked ? view.store.get(picked) : undefined;
    if (!node) return;
    view.select([node.id]);
    if (node.type === "text" && !node.locked) view.state.setState({ editing: { id: node.id, gesture: null } });
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== root.current || onSpaceDown(event)) return;
    canvasKeyDown(view, event.nativeEvent);
  };
  const onDrop = (event: DragEvent) => {
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    event.preventDefault();
    const at = view.toWorld(event.clientX, event.clientY);
    void addImages(view, files, { x: Math.round(at.x), y: Math.round(at.y) }).then(onProblem);
  };
  return (
    <div
      ref={root}
      data-canvas-editor=""
      tabIndex={0}
      aria-label="Canvas"
      className={cn("canvas-viewport", panning && "canvas-panning", tool !== "select" && "canvas-drawing")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerLeave={() => view.state.setState({ hover: null })}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      onKeyUp={onSpaceUp}
      onCopy={(event) => !inField(event.target) && copySelection(view, event.clipboardData) && event.preventDefault()}
      onCut={(event) => !inField(event.target) && cutSelection(view, event.clipboardData) && event.preventDefault()}
      onPaste={(event) => {
        if (inField(event.target)) return;
        event.preventDefault();
        void pasteInto(view, event.clipboardData).then(onProblem);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDrop={onDrop}
    >
      <style href="openorc-canvas-world" precedence="default">
        {WORLD_CSS}
      </style>
      <div ref={world} className="canvas-world">
        {roots.map((id) => (
          <NodeView key={id} id={id} />
        ))}
      </div>
      <Overlay />
      {labeling ? <ConnectorLabelEditor id={labeling} onDone={() => setLabeling(null)} /> : null}
    </div>
  );
}

/**
 * Keeps what the view shows in step with the canvas: connectors measure again, what others removed leaves the selection,
 * and the typefaces layers come to name are drawn.
 */
function useCanvasChanges(view: CanvasView, store: DocStore): void {
  useEffect(
    () =>
      store.onChange((change) => {
        view.relayout();
        if (!change.removed.size) return;
        const { selection, hover, editing } = view.state.getState();
        const kept = selection.filter((id) => !change.removed.has(id));
        view.state.setState({
          selection: kept.length === selection.length ? selection : kept,
          hover: hover && change.removed.has(hover) ? null : hover,
          editing: editing && change.removed.has(editing.id) ? null : editing,
        });
      }),
    [view, store],
  );
  useEffect(() => () => view.dispose(), [view]);
  useEffect(() => watchCanvasFonts(store), [store]);
}

interface EditorProps {
  canvasId: string;
  name: string;
  threadId: string | null;
  onBack: () => void;
}

function Editor({ live, store, name, threadId, onBack }: Omit<EditorProps, "canvasId"> & { live: LiveCanvas; store: DocStore }) {
  const view = useMemo(() => new CanvasView(live, store), [live, store]);
  const exported = useExportCanvas();
  const [problem, setProblem] = useState<string | null>(null);
  const refusal = useSyncExternalStore(live.subscribe, live.getRefusal);
  useCanvasChanges(view, store);
  return (
    <CanvasViewContext.Provider value={view}>
      <div className="h-full min-h-0 flex flex-col">
        <PanelBar
          title={
            <PageCrumbs parent="Canvases" onParent={onBack}>
              <span className="truncate">{name}</span>
            </PageCrumbs>
          }
        >
          <ZoomButton view={view} />
          <Button size="sm" variant="primary" disabled={exported.pending} onClick={() => exported.run(live.canvasId)}>
            Export…
          </Button>
        </PanelBar>
        {refusal || problem || exported.error ? (
          <PanelNotice tone="bad" role="alert">
            {refusal ?? problem ?? exported.error}
          </PanelNotice>
        ) : null}
        <div className="canvas-stage">
          <LayerMenu threadId={threadId} onProblem={setProblem}>
            <Viewport onProblem={setProblem} />
          </LayerMenu>
          <SelectionBar threadId={threadId} />
          <ToolRail onProblem={setProblem} />
        </div>
      </div>
    </CanvasViewContext.Provider>
  );
}

/** One canvas, drawn as the core holds it, where the person and every agent of the project edit it together. */
export function CanvasEditor({ canvasId, name, threadId, onBack }: EditorProps) {
  const { live, state } = useLiveCanvas(canvasId);
  if (state.phase === "ready") return <Editor live={live} store={state.store} name={name} threadId={threadId} onBack={onBack} />;
  return (
    <div className="h-full min-h-0 flex flex-col">
      <PanelBar
        title={
          <PageCrumbs parent="Canvases" onParent={onBack}>
            <span className="truncate">{name}</span>
          </PageCrumbs>
        }
      />
      {state.phase === "failed" ? (
        <PanelNotice tone="bad" role="alert">
          {state.message}{" "}
          <TextButton underline onClick={() => live.load()}>
            Try again
          </TextButton>
        </PanelNotice>
      ) : null}
      {state.phase === "gone" ? (
        <PanelNotice tone="bad" role="alert">
          This canvas was deleted.{" "}
          <TextButton underline onClick={onBack}>
            See all canvases
          </TextButton>
        </PanelNotice>
      ) : null}
    </div>
  );
}
