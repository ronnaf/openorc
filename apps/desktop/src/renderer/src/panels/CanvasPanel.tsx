import { useEffect } from "react";
import type { CanvasSummary } from "@openorc/protocol";
import { CanvasEditor } from "../components/canvas/CanvasEditor";
import { CanvasList } from "../components/canvas/CanvasList";
import { panelTools, type PanelContext } from "../components/panel-tools";
import { useRpc } from "../lib/client";
import { usePanelSessions, type CanvasPage, type PanelPage } from "../lib/panel-tabs";

/** A canvas tab's name follows the canvas, renamed from anywhere. */
function useCanvasName(projectId: string, page: CanvasPage): void {
  const list = useRpc("canvas.list", { projectId }, { enabled: page.canvasId !== null });
  const name = list.data?.find((canvas) => canvas.id === page.canvasId)?.name;
  useEffect(() => {
    if (page.canvasId && name && name !== page.name) usePanelSessions.getState().renameCanvas(page.canvasId, name);
  }, [page.canvasId, page.name, name]);
}

/**
 * A Canvas tab: the project's canvases, or one of them. A canvas belongs to the project, so every thread of it, and
 * every agent working in one, draws on the same canvases.
 */
export function CanvasPanel({ context, page, onNavigate }: { context: PanelContext; page: CanvasPage; onNavigate: (page: PanelPage) => void }) {
  const projectId = context.project.id;
  useCanvasName(projectId, page);
  const open = (canvas: CanvasSummary) => onNavigate({ kind: "canvas", canvasId: canvas.id, name: canvas.name });
  const list = () => onNavigate({ kind: "canvas", canvasId: null, name: panelTools.canvas.label });
  if (page.canvasId === null) return <CanvasList projectId={projectId} onOpen={open} />;
  const threadId = context.kind === "thread" ? context.thread.id : null;
  return <CanvasEditor key={page.canvasId} canvasId={page.canvasId} name={page.name} threadId={threadId} onBack={list} />;
}
