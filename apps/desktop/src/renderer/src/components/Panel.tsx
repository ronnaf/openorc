import { Fragment, lazy, Suspense, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import { ResizeHandle } from "./ResizeHandle";
import { PANE_MS } from "../lib/motion";
import { requestFilesFocus, useFilesHost } from "../lib/files-tool";
import { useLayout } from "../lib/layout";
import { useWindowCorner } from "../lib/navigation-column";
import { activeTab, currentPage, newPanelSession, sessionTabs, shownTab, usePanelSessions, type PanelPage, type PanelSession, type TabGroup, type WorkTab } from "../lib/panel-tabs";
import { navigateTab, toolPage, usePanelWorkspace } from "../lib/panel-workspace";
import type { LiftTab } from "../lib/use-tab-reorder";
import { useWindowsControls } from "../lib/window";
import { Plus } from "./icons";
import { panelFileScope, terminalId, type PanelContext } from "./panel-tools";
import { PanelContent } from "./PanelContent";
import { PanelGroupDivider } from "./PanelGroupDivider";
import { PanelNavigation } from "./PanelNavigation";
import { PanelNewTab } from "./PanelNewTab";
import { PanelHeader } from "./PanelHeader";
import { CarriedTab, TabLanding, useTabLift } from "./PanelTabDrag";
import { PanelTabs } from "./PanelTabs";
import { IconButton, Tooltip } from "./ui";
import { useFileTabClosing } from "./UnsavedFileDialog";

export { tabsFor, type PanelContext } from "./panel-tools";
const BrowserPanel = lazy(() => import("../panels/BrowserPanel").then((m) => ({ default: m.BrowserPanel })));
const DevicePanel = lazy(() => import("../panels/DevicePanel").then((m) => ({ default: m.DevicePanel })));
const CanvasPanel = lazy(() => import("../panels/CanvasPanel").then((m) => ({ default: m.CanvasPanel })));

function useMountedThroughClose(open: boolean) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => setMounted(false), PANE_MS);
    return () => clearTimeout(timer);
  }, [open]);
  return [open || mounted, setMounted] as const;
}

/** A panel page's name in the renderer log: its tool's, or its kind. */
const panelPageName = (page: PanelPage) => (page.kind === "tool" ? page.tool : page.kind);

/** The page a group's tab shows. `layout` names the stack's groups and sizes, which move a group without resizing it. */
function PanelBody({ context, scope, tab, open, layout }: { context: PanelContext; scope: string; tab: WorkTab; open: boolean; layout: string }) {
  const page = currentPage(tab);
  const previewUrls = useLayout((s) => s.previewUrls);
  // Docked on the left, the panel rides the sidebar's edge: it moves without resizing when either changes.
  const placement = useLayout((s) => `${s.panelSide}:${s.sidebarOpen}:${layout}`);
  const navigate = (next: PanelPage) => navigateTab(scope, tab, next);
  const move = (delta: number) => {
    const next = tab.entries[tab.index + delta];
    if (next?.kind === "browser" && next.url && next.url !== previewUrls[tab.id]) window.openorc.browser.navigate(tab.id, next.url);
    usePanelSessions.getState().move(scope, delta, tab.id);
  };
  const navigation = {
    canGoBack: tab.index > 0,
    canGoForward: tab.index < tab.entries.length - 1,
    onBack: () => move(-1),
    onForward: () => move(1),
    onHome: () => navigate({ kind: "newtab" }),
  };
  const onNavigate = (url: string) => navigate({ kind: "browser", url, title: "" });
  if (page.kind === "browser")
    return open ? (
      <BrowserPanel
        key={tab.id}
        id={tab.id}
        context={scope}
        defaultUrl={page.url}
        navigation={navigation}
        placement={placement}
        onPage={(state) => {
          if (!state.url || state.url === "about:blank") return;
          usePanelSessions.getState().reportBrowser(scope, tab.id, state.url, state.title);
          useLayout.getState().rememberPreviewUrl(tab.id, state.url);
        }}
      />
    ) : null;
  // A device streams only while its tab is the one on screen, so a hidden panel unmounts it.
  if (page.kind === "device") return open ? <DevicePanel key={tab.id} scope={scope} tabId={tab.id} page={page} /> : null;
  if (page.kind === "canvas") return <CanvasPanel context={context} page={page} onNavigate={navigate} />;
  // Only the browser and the new tab, where an address can be typed, carry browser controls.
  if (page.kind !== "newtab") return <PanelContent context={context} page={page} onNavigate={navigate} />;
  const recentUrls = [...new Set(Object.values(previewUrls).filter((url) => /^https?:\/\//i.test(url)))].reverse().slice(0, 4);
  return (
    <div className="h-full flex flex-col min-h-0">
      <PanelNavigation key={`${tab.id}:${tab.index}`} {...navigation} address="" onNavigate={onNavigate} />
      <div className="flex-1 min-h-0">
        <PanelNewTab
          context={context}
          recentUrls={recentUrls}
          onTool={(tool) => {
            if (tool === "file") requestFilesFocus();
            navigate(toolPage(tool));
          }}
          onNavigate={onNavigate}
        />
      </div>
    </div>
  );
}

interface GroupProps {
  context: PanelContext;
  scope: string;
  group: TabGroup;
  /** The stack's top group, whose strip sits on the chrome line in `header`. */
  first: boolean;
  open: boolean;
  mounted: boolean;
  layout: string;
  onClose: (id: string) => void;
  onLift: LiftTab | undefined;
  header: (strip: ReactNode) => ReactNode;
}

/** One group of the panel's stack: its tabs and plus, on the chrome line for the top one, then the page its tab shows. */
function PanelGroup({ context, scope, group, first, open, mounted, layout, onClose, onLift, header }: GroupProps) {
  const sessions = usePanelSessions.getState;
  const tab = shownTab(group);
  const page = currentPage(tab);
  const panel = `panel-group-${group.id}`;
  const focus = () => sessions().focus(scope, group.id);
  const strip = (
    <>
      <PanelTabs group={group} panel={panel} onSelect={(id) => sessions().select(scope, id)} onClose={onClose} onReorder={(id, beforeId) => sessions().reorder(scope, id, beforeId)} onLift={onLift} />
      <Tooltip label="New tab">
        <IconButton aria-label="New tab" className="no-drag" onClick={() => sessions().add(scope, group.id)}>
          <Plus size={15} />
        </IconButton>
      </Tooltip>
    </>
  );
  return (
    <section className="panel-group" data-panel-group={group.id} style={{ flexGrow: group.size }} onPointerDownCapture={focus} onFocusCapture={focus}>
      {first ? (
        header(strip)
      ) : (
        <div className="panel-group-header" data-panel-group-header="">
          {strip}
        </div>
      )}
      <div id={panel} role="tabpanel" aria-labelledby={`panel-tab-${tab.id}`} data-file-workspace={page.kind === "file" || undefined} className="panel-content flex-1 min-h-0">
        {/* A tool that fails, or whose code fails to load, takes only its tab's page; another tab or page draws afresh. */}
        {mounted ? (
          <ErrorBoundary where={`panel:${panelPageName(page)}`} title="Could not show this panel" resetKeys={[scope, tab.id, tab.index, page.kind]}>
            <Suspense fallback={null}>
              <PanelBody context={context} scope={scope} tab={tab} open={open} layout={layout} />
            </Suspense>
          </ErrorBoundary>
        ) : null}
      </div>
      <TabLanding group={group.id} />
    </section>
  );
}

/**
 * The panel's groups, stacked from top to bottom with a seam between each two that resizes them. A tab pulled out of
 * its strip can join another group or split one; a tab can only leave a strip when there is somewhere else for it.
 */
function PanelStack({ session, ...props }: Omit<GroupProps, "group" | "first" | "layout" | "onLift"> & { session: PanelSession }) {
  const stack = useRef<HTMLDivElement>(null);
  const lift = useTabLift(props.scope, stack);
  const layout = session.groups.map((group) => `${group.id}=${group.size}`).join(" ");
  const resize = (sizes: Record<string, number>) => usePanelSessions.getState().resize(props.scope, sizes);
  return (
    <div ref={stack} className="panel-stack">
      {session.groups.map((group, index) => (
        <Fragment key={group.id}>
          {index > 0 ? <PanelGroupDivider above={session.groups[index - 1]!} below={group} stack={stack} onResize={resize} /> : null}
          <PanelGroup {...props} group={group} first={index === 0} layout={layout} onLift={session.groups.length > 1 || group.tabs.length > 1 ? lift : undefined} />
        </Fragment>
      ))}
      <CarriedTab scope={props.scope} />
    </div>
  );
}

/** Closing a tab ends its preview and its own shell. The panel's last tab hides the panel; otherwise focus goes to the tab that takes over. */
function tabCloser(context: PanelContext, scope: string, panel: RefObject<HTMLElement | null>, setMounted: (mounted: boolean) => void) {
  return (id: string) => {
    const sessions = usePanelSessions.getState();
    const tabs = sessionTabs(sessions.sessions[scope] ?? newPanelSession(scope));
    const closed = tabs.find((entry) => entry.id === id);
    if (!closed) return;
    window.openorc.browser?.close?.(id);
    // A Terminal tab's own shell has no other tab to come back to, so it ends with its tab.
    for (const page of closed.entries) if (page.kind === "tool" && page.shell) window.openorc.terminal.kill(terminalId(context, page));
    sessions.close(scope, id);
    const ownsPanel = () => panel.current?.dataset.panelScope === scope;
    if (!ownsPanel() || !useLayout.getState().panelOpen) return;
    if (tabs.length === 1) {
      const toggle = document.querySelector<HTMLButtonElement>('[aria-controls="work-panel"][aria-pressed="true"]');
      // The session now holds a fresh launcher. Skip the slide so it first appears on reopen.
      setMounted(false);
      useLayout.getState().setPanel(false);
      requestAnimationFrame(() => {
        if (!ownsPanel()) return;
        if (!useLayout.getState().panelOpen && (document.activeElement === document.body || document.activeElement?.closest("#work-panel[inert]"))) toggle?.focus({ preventScroll: true });
      });
      return;
    }
    requestAnimationFrame(() => {
      if (!ownsPanel() || !useLayout.getState().panelOpen) return;
      const now = usePanelSessions.getState().sessions[scope];
      if (now) document.getElementById(`panel-tab-${activeTab(now).id}`)?.focus();
    });
  };
}

export function Panel({ context }: { context: PanelContext }) {
  const panel = useRef<HTMLElement>(null);
  const open = useLayout((s) => s.panelOpen);
  const expanded = useLayout((s) => s.panelExpanded) && open;
  const sidebarOpen = useLayout((s) => s.sidebarOpen);
  const side = useLayout((s) => s.panelSide);
  const [mounted, setMounted] = useMountedThroughClose(open);
  const { scope, session } = usePanelWorkspace(context);
  useFilesHost(panelFileScope(context));
  const windowsControls = useWindowsControls();
  const closeTab = tabCloser(context, scope, panel, setMounted);
  const closing = useFileTabClosing(session, { close: closeTab, show: (id) => usePanelSessions.getState().select(scope, id) });
  const corner = useWindowCorner();
  const header = (strip: ReactNode) => (
    <PanelHeader side={side} expanded={expanded} sidebarOpen={sidebarOpen} corner={corner} windowsControls={windowsControls}>
      {strip}
    </PanelHeader>
  );
  return (
    <>
      {open && !expanded ? <ResizeHandle edge="panel" /> : null}
      <aside
        ref={panel}
        id="work-panel"
        data-panel-scope={scope}
        className="panel-shell shrink-0 h-full"
        style={mounted ? undefined : { transition: "none" }}
        data-open={open}
        data-side={side}
        data-expanded={expanded || undefined}
        data-thread-owner={context.kind === "thread" ? context.thread.id : undefined}
        aria-hidden={!open}
        inert={!open}
        onKeyDown={(event) => {
          if (expanded && event.key === "Escape" && !event.defaultPrevented) useLayout.getState().setPanelExpanded(false);
        }}
      >
        <div className="panel-pane h-full flex flex-col" data-plane="tile">
          <PanelStack context={context} scope={scope} session={session} open={open} mounted={mounted} onClose={closing.requestClose} header={header} />
        </div>
      </aside>
      {closing.dialog}
    </>
  );
}
