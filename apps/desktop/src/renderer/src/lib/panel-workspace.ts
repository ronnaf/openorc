import { useCallback, useEffect, useMemo } from "react";
import { panelFileScope, panelScope, panelTools, type PanelContext } from "../components/panel-tools";
import { useBrowserPreview } from "./browser-preview";
import { useLayout, type ChangeSelection, type FileSelection, type PanelRequest, type PanelTab } from "./layout";
import { activeTab, currentPage, newPanelSession, pageType, sessionTabs, usePanelSessions, type PanelPage, type WorkTab } from "./panel-tabs";
import { core, type CanvasPanelPush, type DevicePanelPush } from "./rpc";

export function toolPage(tool: PanelTab): PanelPage {
  if (tool === "newtab" || tool === "browser") return { kind: "newtab" };
  if (tool === "file" || tool === "changes") return { kind: tool, selection: null };
  if (tool === "device") return { kind: "device", deviceId: null, name: panelTools.device.label };
  if (tool === "canvas") return { kind: "canvas", canvasId: null, name: panelTools.canvas.label };
  return { kind: "tool", tool };
}

/** An agent's device joins or leaves its conversation's tabs, whether or not that conversation is on screen. */
export function applyDevicePanelPush(push: DevicePanelPush): void {
  const sessions = usePanelSessions.getState();
  if (push.action === "open") sessions.open(push.surface, { kind: "device", deviceId: push.deviceId, name: push.name });
  else sessions.dropDevice(push.surface, push.deviceId);
}
core.onDevicePanel(applyDevicePanelPush);

/**
 * A canvas an agent draws on joins its conversation's tabs. A tab that already shows it keeps its place, so drawing
 * again never takes the person away from the tab they chose.
 */
export function applyCanvasPanelPush(push: CanvasPanelPush): void {
  const sessions = usePanelSessions.getState();
  const saved = sessions.sessions[push.surface];
  const shown = saved && sessionTabs(saved).some((tab) => tab.entries.some((page) => page.kind === "canvas" && page.canvasId === push.canvasId));
  if (!shown) sessions.open(push.surface, { kind: "canvas", canvasId: push.canvasId, name: push.name });
}
core.onCanvasPanel(applyCanvasPanelPush);

/** Whether the conversation's panel shows this canvas in the tab in front where it last worked. */
function showsCanvas(surface: string, canvasId: string): boolean {
  const saved = usePanelSessions.getState().sessions[surface];
  const page = saved ? currentPage(activeTab(saved)) : null;
  return page?.kind === "canvas" && page.canvasId === canvasId;
}

/** A device an agent opens, or a canvas it starts drawing on, in the conversation on screen shows the panel too, the way its browser preview does. */
function useAgentReveal(surface: string | null): void {
  useEffect(() => {
    if (!surface) return;
    const show = () => useLayout.getState().showForAgent();
    const offDevice = core.onDevicePanel((push) => {
      if (push.action === "open" && push.surface === surface) show();
    });
    const offCanvas = core.onCanvasPanel((push) => {
      if (push.surface === surface && showsCanvas(surface, push.canvasId)) show();
    });
    return () => {
      offDevice();
      offCanvas();
    };
  }, [surface]);
}

function scopedChanges(context: PanelContext, changes: ChangeSelection | null): ChangeSelection | null {
  if (!changes) return null;
  return context.kind === "thread" && context.thread.id === changes.id ? changes : null;
}

/** A canvas a link opens. A tab already showing it keeps its name. */
function linkedCanvas(scope: string, canvasId: string): PanelPage {
  const saved = usePanelSessions.getState().sessions[scope];
  const shown = saved ? sessionTabs(saved).flatMap((tab) => tab.entries) : [];
  return shown.find((page) => page.kind === "canvas" && page.canvasId === canvasId) ?? { kind: "canvas", canvasId, name: panelTools.canvas.label };
}

function requestedPage(context: PanelContext, { tab, commit, canvasId }: PanelRequest, file: FileSelection | null, changes: ChangeSelection | null): PanelPage {
  if (tab === "commits" && commit) return { kind: "tool", tool: tab, commit };
  if (tab === "canvas" && canvasId) return linkedCanvas(panelScope(context), canvasId);
  if (tab === "browser") return { kind: "browser", url: useLayout.getState().previewUrls[panelScope(context)] ?? "", title: "" };
  const scope = panelFileScope(context);
  if (tab === "file" && file && scope.kind === file.scope.kind && scope.id === file.scope.id) return { kind: "file", selection: file };
  if (tab === "changes") return { kind: "changes", selection: scopedChanges(context, changes) };
  return toolPage(tab);
}

/** Shows a page in one tab; a page on the web is loaded into the tab's own view as well. */
export function navigateTab(scope: string, tab: WorkTab, next: PanelPage): void {
  if (next.kind === "newtab" && currentPage(tab).kind === "newtab") return;
  if (next.kind === "browser") window.openorc.browser?.navigate?.(tab.id, next.url);
  usePanelSessions.getState().navigate(scope, next, tab.id);
}

/** A conversation's panel session, opening what the layout asks for in it and naming the tool in front where the conversation last worked. */
export function usePanelWorkspace(context: PanelContext) {
  const scope = panelScope(context);
  const initial = useMemo(() => newPanelSession(scope), [scope]);
  const session = usePanelSessions((s) => s.sessions[scope]) ?? initial;
  const page = currentPage(activeTab(session));
  const open = useLayout((s) => s.panelOpen);
  const request = useLayout((s) => s.panelRequest);
  useEffect(() => {
    if (!open) return;
    if (request) {
      const layout = useLayout.getState();
      usePanelSessions.getState().open(scope, requestedPage(context, request, layout.selectedFile, layout.selectedChanges));
      useLayout.setState({ panelRequest: null });
    } else useLayout.setState({ panelTab: pageType(page) });
  }, [context, scope, request, open, page]);
  const reveal = useCallback(
    (id: string) => {
      const saved = usePanelSessions.getState().sessions[scope];
      const existing = saved ? sessionTabs(saved).find((entry) => entry.id === id) : undefined;
      const old = existing ? currentPage(existing) : null;
      if (old?.kind === "browser") usePanelSessions.getState().select(scope, id);
      else usePanelSessions.getState().open(scope, { kind: "browser", url: "", title: "" }, id);
      useLayout.getState().showForAgent();
    },
    [scope],
  );
  const agentSurface = context.kind === "thread" || context.kind === "task" ? scope : null;
  useBrowserPreview(agentSurface, reveal);
  useAgentReveal(agentSurface);
  return { scope, session };
}
