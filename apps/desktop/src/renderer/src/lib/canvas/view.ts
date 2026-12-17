import { createContext, useContext, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { DocStore, Point, Rect } from "@openorc/canvas";
import type { LiveCanvas } from "./live";

export type CanvasTool = "select" | "frame" | "rectangle" | "ellipse" | "text" | "connector";

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

/** Something being drawn or dragged out, in canvas coordinates: a marquee, a new shape, or a new connector's line. */
export type Draft = { kind: "marquee"; rect: Rect } | { kind: "shape"; tool: CanvasTool; rect: Rect } | { kind: "line"; from: Point; to: Point; target: string | null };

export interface ViewState {
  selection: readonly string[];
  tool: CanvasTool;
  /** The text layer being typed into, and the gesture that made it when it is new, which its words join. */
  editing: { id: string; gesture: string | null } | null;
  /** The layer under the pointer, outlined while nothing is dragged. */
  hover: string | null;
  draft: Draft | null;
  /** A drag is moving or resizing layers, so the overlay keeps quiet. */
  dragging: boolean;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;
/** Room kept clear around what the camera frames. */
const ROOM = 48;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Where each canvas was last looked at in this window, so a tab opened again shows the same place. */
const cameras = new Map<string, Camera>();

/**
 * One editor's view of a canvas: where it looks, the elements that draw each layer, and what is selected. Editing goes
 * through the canvas it views, which every editor of it in this window shares.
 */
export class CanvasView {
  readonly elements = new Map<string, HTMLElement>();
  readonly state: StoreApi<ViewState> = createStore<ViewState>(() => ({ selection: [], tool: "select", editing: null, hover: null, draft: null, dragging: false }));
  viewport: HTMLElement | null = null;
  private camera: Camera;
  private readonly cameraListeners = new Set<() => void>();
  private layoutTick = 0;
  private readonly layoutListeners = new Set<() => void>();
  /** A layer that changes size by itself, as text does while typed into or an image once loaded, moves the connectors on it. */
  private readonly resizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.relayout());

  constructor(
    readonly live: LiveCanvas,
    readonly store: DocStore,
  ) {
    this.camera = cameras.get(live.canvasId) ?? { x: 0, y: 0, zoom: 1 };
  }

  /** Whether this window has looked at the canvas before, so the view opens where it was left. */
  get placed(): boolean {
    return cameras.has(this.live.canvasId);
  }

  readonly register = (id: string, element: HTMLElement | null): void => {
    const before = this.elements.get(id);
    if (before && before !== element) this.resizes?.unobserve(before);
    if (element) {
      this.elements.set(id, element);
      this.resizes?.observe(element);
    } else this.elements.delete(id);
  };

  /** Stops watching layers' sizes, as the editor closes. */
  dispose(): void {
    this.resizes?.disconnect();
  }

  // Camera

  readonly getCamera = (): Camera => this.camera;

  readonly subscribeCamera = (listener: () => void): (() => void) => {
    this.cameraListeners.add(listener);
    return () => this.cameraListeners.delete(listener);
  };

  setCamera(next: Camera): void {
    this.camera = { x: next.x, y: next.y, zoom: clamp(next.zoom, MIN_ZOOM, MAX_ZOOM) };
    cameras.set(this.live.canvasId, this.camera);
    this.cameraListeners.forEach((listener) => listener());
  }

  panBy(dx: number, dy: number): void {
    this.setCamera({ ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy });
  }

  /** Zooms by a factor about a point of the viewport, which stays still. */
  zoomAt(factor: number, screenX: number, screenY: number): void {
    const { x, y, zoom } = this.camera;
    const next = clamp(zoom * factor, MIN_ZOOM, MAX_ZOOM);
    this.setCamera({ x: screenX - ((screenX - x) / zoom) * next, y: screenY - ((screenY - y) / zoom) * next, zoom: next });
  }

  zoomBy(factor: number): void {
    const { width, height } = this.size();
    this.zoomAt(factor, width / 2, height / 2);
  }

  /** Frames a canvas rectangle in the viewport, never closer than actual size. */
  fit(rect: Rect): void {
    const { width, height } = this.size();
    const room = Math.min(ROOM, width / 8, height / 8);
    const zoom = clamp(Math.min((width - room * 2) / Math.max(rect.width, 1), (height - room * 2) / Math.max(rect.height, 1), 1), MIN_ZOOM, MAX_ZOOM);
    this.setCamera({ x: width / 2 - (rect.x + rect.width / 2) * zoom, y: height / 2 - (rect.y + rect.height / 2) * zoom, zoom });
  }

  size(): { width: number; height: number } {
    return { width: this.viewport?.clientWidth ?? 1, height: this.viewport?.clientHeight ?? 1 };
  }

  /** Canvas coordinates of a pointer position. */
  toWorld(clientX: number, clientY: number): Point {
    const origin = this.viewport?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const { x, y, zoom } = this.camera;
    return { x: (clientX - origin.left - x) / zoom, y: (clientY - origin.top - y) / zoom };
  }

  /** A canvas rectangle in viewport pixels. */
  toScreen(rect: Rect): Rect {
    const { x, y, zoom } = this.camera;
    return { x: rect.x * zoom + x, y: rect.y * zoom + y, width: rect.width * zoom, height: rect.height * zoom };
  }

  /** A layer's box in canvas coordinates as the browser laid it out, or null when it is not drawn. */
  readonly worldRect = (id: string): Rect | null => {
    const element = this.elements.get(id);
    if (!element || !this.viewport || !element.getClientRects().length) return null;
    const box = element.getBoundingClientRect();
    const origin = this.viewport.getBoundingClientRect();
    const { x, y, zoom } = this.camera;
    return { x: (box.left - origin.left - x) / zoom, y: (box.top - origin.top - y) / zoom, width: box.width / zoom, height: box.height / zoom };
  };

  /** The part of the canvas the viewport shows. */
  visibleRect(): Rect {
    const { x, y, zoom } = this.camera;
    const { width, height } = this.size();
    return { x: -x / zoom, y: -y / zoom, width: width / zoom, height: height / zoom };
  }

  // Layout: connectors measure the layers they join, so they draw again whenever a layer may have moved.

  readonly getLayout = (): number => this.layoutTick;

  readonly subscribeLayout = (listener: () => void): (() => void) => {
    this.layoutListeners.add(listener);
    return () => this.layoutListeners.delete(listener);
  };

  relayout(): void {
    this.layoutTick += 1;
    this.layoutListeners.forEach((listener) => listener());
  }

  // Selection and tools

  select(ids: readonly string[]): void {
    const now = this.state.getState().selection;
    if (ids.length === now.length && ids.every((id, i) => id === now[i])) return;
    this.state.setState({ selection: ids });
  }

  get selection(): readonly string[] {
    return this.state.getState().selection;
  }

  setTool(tool: CanvasTool): void {
    this.state.setState({ tool, ...(tool === "select" ? {} : { hover: null }) });
  }
}

export const CanvasViewContext = createContext<CanvasView | null>(null);

export function useCanvasView(): CanvasView {
  const view = useContext(CanvasViewContext);
  if (!view) throw new Error("Canvas views draw inside a canvas editor.");
  return view;
}

export function useViewState<T>(view: CanvasView, selector: (state: ViewState) => T): T {
  return useStore(view.state, selector);
}

export function useCamera(view: CanvasView): Camera {
  return useSyncExternalStore(view.subscribeCamera, view.getCamera);
}

export function useLayoutTick(view: CanvasView): number {
  return useSyncExternalStore(view.subscribeLayout, view.getLayout);
}
