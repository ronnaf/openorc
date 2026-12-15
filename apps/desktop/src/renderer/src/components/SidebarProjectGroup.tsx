import { useRef, useState, type ReactNode, type RefObject } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Menu } from "@base-ui/react/menu";
import type { GroupProject, ProjectActivity } from "@openorc/client";
import { WORKSPACE_ID, type ProjectThreadOrder } from "@openorc/protocol";
import { CoversPreview } from "../lib/browser-preview";
import { dismissCompactNavigation } from "../lib/compact-navigation";
import { cn } from "../lib/cn";
import { newThread, openProject } from "../lib/router";
import { useUi } from "../lib/ui";
import { useProjectAccess } from "../lib/project-access";
import { useProjectEnvironment } from "../lib/project-environment";
import { useThreadPrefsSave, type ThreadPrefsSave } from "../lib/thread-prefs";
import { floatingGround } from "../lib/use-anchor-ground";
import { ArrowDownUp, Check, ChevronRight, CircleCheck, Image as ImageIcon, MoreHorizontal, People, Plus, Settings, SlidersHorizontal, X } from "./icons";
import { menuItem, menuItemDanger, menuPopup, menuSeparator, submenuPosition } from "./menu";
import { ProjectIconChooser, ProjectLogo } from "./ProjectIconPicker";
import { RemoveProjectDialog } from "./ProjectMenu";
import type { MenuParts } from "./ThreadActions";
import { Tooltip } from "./ui";

const startThread = (projectId: string) => {
  newThread(projectId);
  dismissCompactNavigation();
};

/**
 * One project's part of the thread list: its mark and name as a quiet label that folds the group, with how many of its threads
 * wait on the person and, on hover or focus, the project's actions and New thread there; then its rows, "Show N more"
 * while some are past the page, and its Resolved. A right click on the label gives the same actions.
 */
export function SidebarProjectGroup({
  project,
  open,
  waiting,
  activity,
  hidden,
  onToggle,
  onShowMore,
  resolved,
  children,
}: {
  project: GroupProject;
  open: boolean;
  waiting: number;
  /** What its threads are up to, as its mark shows it. */
  activity: ProjectActivity;
  /** How many of its threads are past the page, for "Show N more". */
  hidden: number;
  onToggle: () => void;
  onShowMore: () => void;
  /** Its Resolved, under the rows. */
  resolved: ReactNode;
  children: ReactNode;
}) {
  const [animate, setAnimate] = useState(false);
  const label = useRef<HTMLButtonElement>(null);
  const actions = useProjectDialogs(project, label);
  return (
    <section className="sidebar-section sidebar-project" data-open={open || undefined} aria-label={project.name}>
      <div className="sidebar-project-head" data-project-label={project.id}>
        <ProjectActions project={project} actions={actions}>
          <ContextMenu.Trigger
            render={<button ref={label} type="button" />}
            aria-expanded={open}
            aria-label={waiting ? `${project.name}, ${waiting} waiting` : project.name}
            className="sidebar-section-toggle no-drag"
            onClick={() => {
              setAnimate(true);
              onToggle();
            }}
          >
            <span className="sidebar-project-mark" aria-hidden="true">
              <ProjectLogo project={project} cube={{ activity }} size={16} />
            </span>
            <span className="sidebar-project-name" data-tip={project.name}>
              {project.name}
            </span>
            <ChevronRight size={12} className="sidebar-section-chevron" />
            {waiting ? <span className="sidebar-count tabular">{waiting}</span> : null}
          </ContextMenu.Trigger>
        </ProjectActions>
        {project.cloud && !actions.organization ? null : (
          <div className="sidebar-project-tools">
            <ProjectMoreMenu project={project} actions={actions} />
            <Tooltip label="New thread">
              <button type="button" aria-label={`New thread in ${project.name}`} className="sidebar-project-tool no-drag" onClick={() => startThread(project.id)}>
                <Plus size={14} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
      <div className={cn("sidebar-thread-list", animate && open && "motion-stagger")}>
        {children}
        {open && hidden ? (
          <button type="button" className="browser-load-more" onClick={onShowMore}>
            Show {hidden} more
          </button>
        ) : null}
        {resolved}
      </div>
      {actions.dialogs}
    </section>
  );
}

type ProjectDialogs = ReturnType<typeof useProjectDialogs>;

/**
 * The dialogs a project's actions open, shared by its label's right click and the More button at its end, and the save
 * of how it lists its threads, held here rather than in a menu so a refusal that comes once the menu has closed still
 * puts the choice back and keeps its words for the next time the menu opens.
 */
function useProjectDialogs(project: GroupProject, anchor: RefObject<HTMLButtonElement | null>) {
  const access = useProjectAccess(project.id);
  const environment = useProjectEnvironment(project.id);
  const threads = useThreadPrefsSave(project.id, project.prefs);
  const [choosing, setChoosing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const own = project.id !== WORKSPACE_ID;
  return {
    organization: access.organization,
    threads,
    access: access.open,
    environment: environment.open,
    choose: () => setChoosing(true),
    remove: () => setRemoving(true),
    dialogs: (
      <>
        {own && project.rootPath ? <ProjectIconChooser rootPath={project.rootPath} open={choosing} onOpenChange={setChoosing} anchor={anchor} /> : null}
        {removing ? <RemoveProjectDialog project={project} onClose={() => setRemoving(false)} /> : null}
        {access.dialog}
        {environment.dialog}
      </>
    ),
  };
}

/**
 * Every action a project has, as menu items: a new thread or task there, its icon, how it lists its threads, resolving
 * them all, its settings and its removal. No project, the Workspace's, has only a new thread there, how it lists its
 * threads and resolving them all. A project only OpenOrc Cloud has keeps its threads there, out of this Mac's reach.
 */
function ProjectMenuItems({ project, parts: M, actions }: { project: GroupProject; parts: MenuParts; actions: ProjectDialogs }) {
  const own = project.id !== WORKSPACE_ID;
  return (
    <>
      <M.Item className={menuItem} onClick={() => startThread(project.id)}>
        <Plus size={13} /> New thread
      </M.Item>
      {actions.access ? (
        <M.Item className={menuItem} onClick={actions.access}>
          <People size={13} /> Project access…
        </M.Item>
      ) : null}
      {actions.environment ? (
        <M.Item className={menuItem} onClick={actions.environment}>
          <SlidersHorizontal size={13} /> Environment…
        </M.Item>
      ) : null}
      {own && !project.cloud ? (
        <>
          <M.Item className={menuItem} onClick={() => useUi.getState().openNewTask(project.id)}>
            <Plus size={13} /> New task
          </M.Item>
          <M.Separator className={menuSeparator} />
          <M.Item className={menuItem} disabled={!project.rootPath} onClick={actions.choose}>
            <ImageIcon size={13} /> Choose icon…
          </M.Item>
          <ThreadsItem threads={actions.threads} parts={M} />
          <ResolveAllItem project={project} parts={M} />
          <M.Item className={menuItem} onClick={() => openProject(project.id)}>
            <Settings size={13} /> Project settings
          </M.Item>
          <M.Separator className={menuSeparator} />
          <M.Item className={menuItemDanger} onClick={actions.remove}>
            <X size={13} /> Remove project…
          </M.Item>
        </>
      ) : null}
      {own ? null : (
        <>
          <M.Separator className={menuSeparator} />
          <ThreadsItem threads={actions.threads} parts={M} />
          <ResolveAllItem project={project} parts={M} />
        </>
      )}
    </>
  );
}

/** Resolve all threads, which asks first in a dialog the app draws, so the menu closing does not close it. */
function ResolveAllItem({ project, parts: M }: { project: GroupProject; parts: MenuParts }) {
  return (
    <M.Item className={menuItem} onClick={() => useUi.getState().setResolveAll({ projectId: project.id, name: project.name })}>
      <CircleCheck size={13} /> Resolve all threads…
    </M.Item>
  );
}

const THREAD_ORDERS: readonly { order: ProjectThreadOrder; label: string }[] = [
  { order: "activity", label: "Sort by latest activity" },
  { order: "created", label: "Sort by date created" },
];

/**
 * How the project lists its threads, each choice saved at once with the menu kept open on it: their order, whether
 * quiet ones go to Resolved by their age, and whether resolved ones stay there through work the person did not write.
 */
function ThreadsItem({ threads: { prefs, save, pending, error }, parts: M }: { threads: ThreadPrefsSave; parts: MenuParts }) {
  const tick = (on: boolean) => <Check size={13} className={on ? "text-accent-ink" : "text-transparent"} />;
  const sortBy = (threadOrder: ProjectThreadOrder) => {
    if (threadOrder !== prefs.threadOrder) save({ threadOrder });
  };
  return (
    <M.SubmenuRoot>
      <M.SubmenuTrigger className={menuItem}>
        <ArrowDownUp size={13} /> Threads
        <ChevronRight size={14} className="ml-auto" />
      </M.SubmenuTrigger>
      <M.Portal>
        <CoversPreview />
        <M.Positioner {...submenuPosition}>
          <M.Popup ref={floatingGround} className={menuPopup}>
            <M.RadioGroup aria-label="Sort threads" value={prefs.threadOrder} onValueChange={sortBy}>
              {THREAD_ORDERS.map(({ order, label }) => (
                <M.RadioItem key={order} value={order} className={menuItem} disabled={pending}>
                  {tick(prefs.threadOrder === order)} {label}
                </M.RadioItem>
              ))}
            </M.RadioGroup>
            <M.Separator className={menuSeparator} />
            <M.CheckboxItem className={menuItem} checked={prefs.autoResolve} disabled={pending} onCheckedChange={(autoResolve) => save({ autoResolve })}>
              {tick(prefs.autoResolve)} Resolve quiet threads
            </M.CheckboxItem>
            <M.CheckboxItem className={menuItem} checked={prefs.keepResolved} disabled={pending} onCheckedChange={(keepResolved) => save({ keepResolved })}>
              {tick(prefs.keepResolved)} Keep resolved threads resolved
            </M.CheckboxItem>
            {error ? (
              <p role="alert" className="max-w-64 px-2 py-1 text-xs text-bad break-words">
                {error.message}
              </p>
            ) : null}
          </M.Popup>
        </M.Positioner>
      </M.Portal>
    </M.SubmenuRoot>
  );
}

/** The project's actions on its label's right click, or the context menu key while the label has focus. */
function ProjectActions({ project, actions, children }: { project: GroupProject; actions: ProjectDialogs; children: ReactNode }) {
  return (
    <ContextMenu.Root disabled={project.cloud && !actions.organization && !actions.environment}>
      {children}
      <ContextMenu.Portal>
        <CoversPreview />
        <ContextMenu.Positioner collisionPadding={8} className="z-40">
          <ContextMenu.Popup ref={floatingGround} className={menuPopup}>
            <ProjectMenuItems project={project} parts={ContextMenu as unknown as MenuParts} actions={actions} />
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** The same actions from a button at the label's end, shown on hover or focus, so the keyboard and a click reach them. */
function ProjectMoreMenu({ project, actions }: { project: GroupProject; actions: ProjectDialogs }) {
  return (
    <Menu.Root>
      <Menu.Trigger render={<button type="button" />} aria-label={`More for ${project.name}`} className="sidebar-project-tool no-drag">
        <MoreHorizontal size={14} />
      </Menu.Trigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={4} align="start" collisionPadding={8} className="z-40">
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <ProjectMenuItems project={project} parts={Menu as unknown as MenuParts} actions={actions} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
