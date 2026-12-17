import { AppOnboarding } from "./AppOnboarding";
import { lazy, Suspense, type ReactNode } from "react";
import { AppUpdateNotice } from "./components/AppUpdateNotice";
import { CommandPalette } from "./components/CommandPalette";
import { Sidebar } from "./components/Sidebar";
import { OrganizationProvider } from "./components/OrganizationProvider";
import { OrganizationPeople } from "./views/OrganizationPeople";
import { OrganizationStart } from "./views/OrganizationStart";
import { OrganizationWorkGate } from "./components/OrganizationWorkGate";
import { useOrganization } from "./lib/organization-context";
import { DeleteThreadDialog } from "./components/ThreadActions";
import { ThreadMoveDialog } from "./components/ThreadMoveDialog";
import { CloudMoveDialog } from "./components/CloudMoveDialog";
import { RemoveWorktreeDialog } from "./components/RemoveWorktreeDialog";
import { ResolveAllDialog } from "./components/ResolveAllDialog";
import { ThreadWorkspace } from "./components/ThreadWorkspace";
import { TooltipProvider } from "./components/ui";
import { ImportProjectDialog } from "./dialogs/ImportProjectDialog";
import { ImportSessionsDialog } from "./dialogs/ImportSessionsDialog";
import { NewFileDialog } from "./dialogs/NewFileDialog";
import { useSettleWhatsNew, WhatsNew } from "./components/WhatsNew";
import { useAppShortcuts } from "./lib/app-shortcuts";
import { useDashboardReadAhead } from "./lib/dashboard-reads";
import { focusedProject, useLayout } from "./lib/layout";
import { useLookHandover } from "./lib/mac-look";
import { useRouter, type Route } from "./lib/router";
import { taskRefKey } from "./lib/task-ref";
import { useUi } from "./lib/ui";
import { useSpaceNavigation } from "./lib/space-navigation";
import { Dashboard } from "./views/Dashboard";
import { Memory } from "./views/Memory";
import { NewSubthread } from "./views/NewSubthread";
import { NewThread } from "./views/NewThread";
import { OrclingDesigner } from "./views/OrclingDesigner";
import { ProjectView } from "./views/ProjectView";
import { PullRequestList } from "./views/PullRequestList";
import { PullRequestView } from "./views/PullRequestView";
import { AutomationPage } from "./views/AutomationPage";
import { Scheduled } from "./views/Scheduled";
import { Settings } from "./views/Settings";
import { AgentUpdateNotice } from "./views/settings-agent-updates";
import { TaskListView } from "./views/TaskList";
import { RetainedTeamChat } from "./components/RetainedTeamChat";
import { TeamChatProvider } from "./components/TeamChatProvider";
import { ErrorBoundary, FailureNotice, type Failure } from "./components/ErrorBoundary";
import { TopBar } from "./components/TopBar";

// The diagnostics screen and its benchmark controls ship only in development and QA builds.
const Diagnostics = __OPENORC_QA__ ? lazy(() => import("./views/Diagnostics").then((m) => ({ default: m.Diagnostics }))) : null;
const NewTask = lazy(() => import("./views/NewTask").then((m) => ({ default: m.NewTask })));
const TaskView = lazy(() => import("./views/TaskView").then((m) => ({ default: m.TaskView })));

function projectForRoute(route: ReturnType<typeof useRouter.getState>["route"], savedProjectId: string | null): string | undefined {
  if (route.view === "project" || route.view === "newthread" || route.view === "newtask") return route.projectId;
  return savedProjectId ?? undefined;
}

/**
 * Navigation, a workspace of up to three conversations, and one shared panel.
 * Task screens keep their own panel; other screens use the main column alone.
 */
export function App() {
  const route = useRouter((state) => state.route);
  const projectId = useLayout(focusedProject);
  useLookHandover();
  useSettleWhatsNew();
  useAppShortcuts(projectForRoute(route, projectId));
  return (
    <TooltipProvider>
      <OrganizationProvider>
        <TeamChatProvider>
          <AppOnboarding>
            <DesktopApp />
          </AppOnboarding>
        </TeamChatProvider>
      </OrganizationProvider>
    </TooltipProvider>
  );
}

function DesktopApp() {
  const space = useSpaceNavigation((state) => state.current);
  const personal = useSpaceNavigation((state) => state.personal);
  const home = space === null || space === personal ? "personal" : space;
  const route = useRouter((s) => s.route);
  const chatWork = useRouter((s) => s.chatWork);
  const workRoute = route.view === "team-chat" ? chatWork : route;
  const projectId = useLayout(focusedProject);
  const currentProject = projectForRoute(route, projectId);
  useDashboardReadAhead();
  return (
    <div className="app-shell h-full flex text-ink">
      <Sidebar key={`sidebar:${home}`} />
      <div key={home} className="work-row flex-1 min-w-0 h-full flex" data-chat={route.view === "team-chat" || undefined}>
        <OrganizationWorkGate route={route}>
          {workRoute ? (
            <ScreenBoundary where="start" title="Could not show this page">
              <StartScreen route={workRoute} />
            </ScreenBoundary>
          ) : null}
          {workRoute?.view === "thread" ? (
            <ScreenBoundary where="threads" title="Could not show these threads">
              <ThreadWorkspace />
            </ScreenBoundary>
          ) : null}
          <ScreenBoundary where="team-chat" title="Could not show this chat" shown={route.view === "team-chat"}>
            <RetainedTeamChat route={route} />
          </ScreenBoundary>
          {route.view === "task" ? (
            <ScreenBoundary where="task" title="Could not show this task">
              <Suspense
                fallback={
                  <Main>
                    <div className="document-skeleton" aria-label="Loading task" />
                  </Main>
                }
              >
                <TaskView key={taskRefKey(route.taskRef ?? { kind: "local", id: route.taskId })} taskId={route.taskId} {...(route.taskRef && { taskRef: route.taskRef })} tab={route.tab} />
              </Suspense>
            </ScreenBoundary>
          ) : null}
          <MainScreen route={route} currentProject={currentProject} />
        </OrganizationWorkGate>
      </div>
      <Overlays currentProject={currentProject} />
    </div>
  );
}

/**
 * The palette, the update notices and the dialogs over the work. One that fails leaves nothing in its place and goes
 * to the log while the work goes on. A notice is drawn again when the route changes; a dialog closes, and opens afresh
 * when asked again.
 */
function Overlays({ currentProject }: { currentProject: string | undefined }) {
  const ui = useUi();
  const route = useRouter((s) => s.route);
  return (
    <>
      <DialogBoundary where="palette" open={ui.palette} close={() => ui.setPalette(false)}>
        <CommandPalette open={ui.palette} onOpenChange={ui.setPalette} />
      </DialogBoundary>
      <div className="workspace-update-notices">
        <ErrorBoundary where="notice:app-update" resetKeys={[route]}>
          <AppUpdateNotice />
        </ErrorBoundary>
        <ErrorBoundary where="notice:agent-update" resetKeys={[route]}>
          <AgentUpdateNotice />
        </ErrorBoundary>
      </div>
      <DialogBoundary where="dialog:import-project" open={ui.importProject} close={() => ui.setImportProject(false)}>
        <ImportProjectDialog open={ui.importProject} onOpenChange={ui.setImportProject} />
      </DialogBoundary>
      <DialogBoundary where="dialog:import-sessions" open={ui.importSessions.open} close={() => ui.setImportSessions(false)}>
        <ImportSessionsDialog open={ui.importSessions.open} projectId={ui.importSessions.projectId ?? currentProject} onOpenChange={(open) => ui.setImportSessions(open)} />
      </DialogBoundary>
      <DialogBoundary where="dialog:delete-thread" open={ui.deleteThreadId} close={() => ui.setDeleteThread(null)}>
        <DeleteThreadDialog />
      </DialogBoundary>
      <DialogBoundary where="dialog:resolve-all" open={ui.resolveAll} close={() => ui.setResolveAll(null)}>
        <ResolveAllDialog />
      </DialogBoundary>
      <DialogBoundary where="dialog:move-thread" open={ui.moveThreadId} close={() => ui.setMoveThread(null)}>
        <ThreadMoveDialog />
      </DialogBoundary>
      <DialogBoundary where="dialog:cloud-move" open={ui.cloudMove} close={() => ui.setCloudMove(null)}>
        <CloudMoveDialog />
      </DialogBoundary>
      <DialogBoundary where="dialog:remove-worktree" open={ui.removeWorktreeThreadId} close={() => ui.setRemoveWorktree(null)}>
        <RemoveWorktreeDialog />
      </DialogBoundary>
      <DialogBoundary where="dialog:new-file" open={ui.newFile} close={() => ui.setNewFile(null)}>
        <NewFileDialog />
      </DialogBoundary>
      <ErrorBoundary where="whats-new" resetKeys={[route]}>
        <WhatsNew />
      </ErrorBoundary>
    </>
  );
}

/**
 * A dialog that fails closes, clearing what opened it in the store. Left open there, asking again would change nothing
 * and the next route would bring it back over another screen; closed, asking again draws it afresh.
 */
function DialogBoundary({ where, open, close, children }: { where: string; open: unknown; close: () => void; children: ReactNode }) {
  const route = useRouter((s) => s.route);
  return (
    <ErrorBoundary where={where} resetKeys={[route, open]} onError={close}>
      {children}
    </ErrorBoundary>
  );
}

/** The screens that start something: a thread, a thread under another, or a task. */
function StartScreen({ route }: { route: Route }) {
  if (route.view === "newthread")
    return (
      <OrganizationStart projectId={route.projectId}>
        <NewThread key={route.projectId ?? ""} projectId={route.projectId} />
      </OrganizationStart>
    );
  if (route.view === "newsubthread") return <NewSubthread key={route.parentId} parentId={route.parentId} />;
  if (route.view !== "newtask") return null;
  return (
    <Main>
      <Suspense fallback={<div className="document-skeleton" aria-label="Loading editor" />}>
        <NewTask key={`${route.projectId ?? ""}:${route.threadId ?? ""}`} projectId={route.projectId} threadId={route.threadId} />
      </Suspense>
    </Main>
  );
}

/** The people of the organization the route names, once it is the one that is open. */
function peopleScreen(organization: ReturnType<typeof useOrganization>, spaceId: string): ReactNode {
  return organization?.organization?.id === spaceId ? <OrganizationPeople key={spaceId} spaceId={spaceId} onInvite={organization.invite} onLeft={organization.refresh} /> : null;
}

/** A new automation's page starts over when the route asks for another one: another project, ready-made one or task. */
const freshAutomationKey = (route: Extract<Route, { view: "newautomation" }>) => `new:${route.projectId}:${route.made ?? ""}:${route.taskId ?? ""}`;

/** The diagnostics screen, in the builds that ship it. */
function diagnosticsScreen(): ReactNode {
  return Diagnostics ? (
    <Suspense fallback={null}>
      <Diagnostics />
    </Suspense>
  ) : null;
}

function MainScreen({ route, currentProject }: { route: Route; currentProject: string | undefined }) {
  const openNewTask = useUi((s) => s.openNewTask);
  const organization = useOrganization();
  let screen: ReactNode;
  switch (route.view) {
    case "people":
      screen = peopleScreen(organization, route.spaceId);
      break;
    case "dashboard":
      screen = <Dashboard />;
      break;
    case "tasks":
      screen = <TaskListView onNewTask={() => openNewTask(currentProject)} />;
      break;
    case "pulls":
      screen = <PullRequestList />;
      break;
    case "pull":
      screen = <PullRequestView key={`${route.projectId}:${route.number}`} projectId={route.projectId} number={route.number} />;
      break;
    case "project":
      screen = <ProjectView projectId={route.projectId} />;
      break;
    case "memory":
      screen = <Memory />;
      break;
    case "scheduled":
      screen = <Scheduled />;
      break;
    case "automation":
      screen = <AutomationPage key={route.automationId} automationId={route.automationId} />;
      break;
    case "newautomation":
      screen = <AutomationPage key={freshAutomationKey(route)} automationId={null} fresh={route} />;
      break;
    case "orcling":
      screen = <OrclingDesigner orclingId={route.orclingId} />;
      break;
    case "settings":
      screen = <Settings route={route} />;
      break;
    case "diagnostics":
      screen = diagnosticsScreen();
      break;
    default:
      screen = null;
  }
  return screen ? <Main>{screen}</Main> : null;
}

/** The main column for screens without a panel. A screen that fails keeps the column and says so, until the route changes. */
export function Main({ children }: { children: React.ReactNode }) {
  const route = useRouter((s) => s.route);
  return (
    <main className="well flex-1 min-w-0 flex flex-col">
      <ErrorBoundary where={`screen:${route.view}`} resetKeys={[route]} fallback={(failure) => <ScreenFailure title="Could not show this page" failure={failure} />}>
        {children}
      </ErrorBoundary>
    </main>
  );
}

/** A screen that failed: a header, so the window still drags and the sidebar can come back, and what failed. */
function ScreenFailure({ title, failure }: { title: string; failure: Failure }) {
  return (
    <>
      <TopBar>
        <span />
      </TopBar>
      <div className="flex-1 min-h-0">
        <FailureNotice title={title} failure={failure} />
      </div>
    </>
  );
}

/**
 * Keeps a screen's failure to its place in the work row, until the route changes. A screen kept mounted out of sight
 * is not `shown`, and its failure stays out of sight too.
 */
function ScreenBoundary({ where, title, shown = true, children }: { where: string; title: string; shown?: boolean; children: ReactNode }) {
  const route = useRouter((s) => s.route);
  const fallback = (failure: Failure) =>
    shown ? (
      <main className="well flex-1 min-w-0 flex flex-col">
        <ScreenFailure title={title} failure={failure} />
      </main>
    ) : null;
  return (
    <ErrorBoundary where={where} resetKeys={[route]} fallback={fallback}>
      {children}
    </ErrorBoundary>
  );
}
