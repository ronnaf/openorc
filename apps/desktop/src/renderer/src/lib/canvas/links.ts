import type { CanvasLink } from "@openorc/protocol";
import { useLayout } from "../layout";

/** The layer a link asked its canvas to show, until an editor of that canvas shows it. Kept apart from the canvas code, which loads with the first canvas opened. */
let wanted: { canvasId: string; layerId: string } | null = null;
const listeners = new Set<() => void>();

/** Opens a link's canvas in the panel, beside `threadId` when given, framed on the layer the link names and with it selected. */
export function openCanvasLink({ canvasId, layerId }: CanvasLink, threadId?: string): void {
  wanted = layerId ? { canvasId, layerId } : null;
  listeners.forEach((listener) => listener());
  useLayout.getState().openCanvas(canvasId, threadId);
}

/** The layer a link asks this canvas to show, taken once, so it is shown once. */
export function takeLinkedLayer(canvasId: string): string | null {
  if (wanted?.canvasId !== canvasId) return null;
  const { layerId } = wanted;
  wanted = null;
  return layerId;
}

/** Calls back as a link is opened, for an editor already showing the canvas it names. */
export function onCanvasLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
