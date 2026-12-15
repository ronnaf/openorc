import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { defaultOrclingLook, WORKSPACE_ID, type ProjectSettings, type RpcParams, type ThreadSummary } from "@openorc/protocol";

vi.hoisted(() => Object.assign(window, { openorc: { platform: "darwin" } }));

const fixture: {
  projects: { id: string; name: string; rootPath: string; settings?: Partial<ProjectSettings> }[];
  /** The Workspace's own settings, which projects.list leaves out. */
  workspace?: Partial<ProjectSettings>;
  threads: (Pick<ThreadSummary, "id" | "title" | "projectId" | "agent" | "activity" | "unread" | "session" | "pinnedAt" | "snoozedUntil" | "lastActivityAt"> &
    Partial<Pick<ThreadSummary, "createdAt" | "archivedAt" | "parentThreadId" | "parentRelation" | "subagent" | "prUrl" | "prState" | "workspaceMode" | "branch" | "owner">>)[];
  tasks?: { status: string; approval?: string }[];
  account?: { state: "signed-in"; email: string; name: string; image: null; plan: { pro: boolean } };
  environment?: boolean;
  /** Whether a read with sub threads answers as the core's tree query does, a page of whole trees, rather than every row. */
  trees?: boolean;
  /**
   * Whether that core is one from before it read an unread sub thread along with its parent, as a Mac the list reads
   * through a space may be, so it holds one back behind the parent's page like the rest.
   */
  holdsUnreadBack?: boolean;
} = vi.hoisted(() => ({ projects: [], threads: [] }));

type FixtureThread = (typeof fixture.threads)[number];

/**
 * The core's answer to a read of threads with their sub threads, as its tree query gives it: roots paged in the order
 * asked, each parent's five newest sub threads unless asked for more, and the open thread's ancestry and every thread at
 * work, waiting or started and unread besides, with how many sub threads each parent holds back. A thread whose parent
 * the filter leaves out stands as a root, as a sub thread that needs the person does in the read of those.
 */
const listTrees = vi.hoisted(() => (params: RpcParams<"threads.list">, eligible: readonly FixtureThread[]) => {
  const byId = new Map(fixture.threads.map((thread) => [thread.id, thread]));
  const listed = new Set(eligible.filter((thread) => thread.parentRelation !== "subagent").map((thread) => thread.id));
  const under = (thread: FixtureThread) => Boolean(thread.parentThreadId && listed.has(thread.parentThreadId));
  const children = (id: string) =>
    fixture.threads
      .filter((thread) => thread.parentThreadId === id && (listed.has(thread.id) || thread.parentRelation === "subagent"))
      .sort((a, b) => Number(a.parentRelation === "subagent") - Number(b.parentRelation === "subagent") || (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
  const tree = (thread: FixtureThread): FixtureThread[] => [thread, ...children(thread.id).flatMap(tree)];
  const activity = (root: FixtureThread) => Math.max(...tree(root).map((thread) => thread.lastActivityAt));
  const roots = fixture.threads.filter((thread) => listed.has(thread.id) && !under(thread));
  roots.sort(params.orderBy === "created" ? (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id) : (a, b) => activity(b) - activity(a) || b.id.localeCompare(a.id));
  const required = new Set<string>();
  const climb = (thread: FixtureThread | undefined) => {
    for (let at = thread; at && !required.has(at.id); at = byId.get(at.parentThreadId ?? "")) required.add(at.id);
  };
  climb(byId.get(params.selectedId ?? ""));
  const unread = (thread: FixtureThread) => !fixture.holdsUnreadBack && thread.unread && thread.parentRelation === "started" && !thread.archivedAt;
  fixture.threads.filter((thread) => thread.activity !== "idle" || unread(thread)).forEach(climb);
  const page = [...new Set([...roots.slice(0, params.limit), ...roots.filter((root) => tree(root).some((thread) => thread.id === params.selectedId))])];
  const rows: ThreadSummary[] = [];
  const visit = (thread: FixtureThread) => {
    const all = children(thread.id);
    const shown = all.filter((child, index) => index < (params.childLimits?.[thread.id] ?? 5) || required.has(child.id));
    rows.push({ ...thread, hiddenChildren: all.length - shown.length } as ThreadSummary);
    shown.forEach(visit);
  };
  page.forEach(visit);
  return rows;
});

/** The core's answer to a thread list, as the fixture's threads read. */
const listThreads = vi.hoisted(() => (params: RpcParams<"threads.list">) => {
  const rows = fixture.threads.filter(
    (thread) =>
      (!params.projectId || thread.projectId === params.projectId) &&
      (!params.projectIds || params.projectIds.includes(thread.projectId)) &&
      (!params.pinnedOnly || thread.pinnedAt) &&
      (!params.needsYou || thread.unread || thread.activity !== "idle") &&
      (params.filter === "archived") === Boolean(thread.archivedAt),
  );
  if (fixture.trees && params.includeChildren) return listTrees(params, rows);
  if (params.orderBy === "activity") rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.id.localeCompare(a.id));
  if (params.orderBy === "created") rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || Number(a.id < b.id) - Number(a.id > b.id));
  return rows.slice(0, params.limit);
});

/** The core's answer to a save of a project's settings: the project, with the change kept. */
const saveSettings = vi.hoisted(() => ({ id, settings }: RpcParams<"projects.updateSettings">) => {
  const project = fixture.projects.find((each) => each.id === id);
  if (project) project.settings = { ...project.settings, ...settings };
  else fixture.workspace = { ...fixture.workspace, ...settings };
  return { ...project, settings: project?.settings ?? fixture.workspace };
});

/** The core's answer to putting a thread in Resolved or bringing it back: the thread, with the change kept. */
const updateThread = vi.hoisted(() => ({ id, patch }: RpcParams<"threads.update">) => {
  const thread = fixture.threads.find((each) => each.id === id);
  if (!thread || patch.archived === undefined) return thread ?? null;
  thread.archivedAt = patch.archived ? Date.now() : null;
  thread.lastActivityAt = patch.archived ? thread.lastActivityAt : Date.now();
  return thread;
});

vi.mock("../lib/client", async (original) => {
  const rpcData = (method: string, params: { id?: string }) => {
    if (method === "threads.get" && !params.id) return null;
    if (method === "projects.list") return fixture.projects;
    if (method === "projects.get") return params.id === WORKSPACE_ID && fixture.workspace ? { id: WORKSPACE_ID, name: "Workspace", rootPath: "", settings: fixture.workspace } : undefined;
    if (method === "tasks.list") return fixture.tasks;
    if (method === "account.status") return fixture.account;
    if (method === "orclings.list") return [{ id: "rini", name: "Rini", threadId: "rini-home", look: defaultOrclingLook }];
    if (method === "threads.get")
      return (
        fixture.threads.find((thread) => thread.id === params.id) ?? {
          id: params.id,
          title: "Notes",
          projectId: WORKSPACE_ID,
          agent: "codex",
          activity: "idle",
          unread: false,
          session: { status: "idle", message: null },
        }
      );
    if (method === "threads.list") return listThreads(params as RpcParams<"threads.list">);
    return undefined;
  };
  return {
    ...(await original<object>()),
    useRpc: (method: string, params: { id?: string }, options?: { enabled?: boolean }) => ({ data: options?.enabled === false ? undefined : rpcData(method, params) }),
    useRun: () => undefined,
  };
});
vi.mock("../lib/rpc", () => ({
  core: {
    call: vi.fn(async (method: string, params: RpcParams<"threads.list">) => {
      if (method === "threads.get") return fixture.threads.find((thread) => thread.id === (params as { id?: string }).id) ?? null;
      if (method === "projects.updateSettings") return saveSettings(params as unknown as RpcParams<"projects.updateSettings">);
      if (method === "threads.update") return updateThread(params as unknown as RpcParams<"threads.update">);
      if (method !== "threads.list") return [];
      return listThreads(params);
    }),
    onPush: () => () => {},
  },
}));
vi.mock("../lib/browser-preview", () => ({ CoversPreview: () => null }));
// The hook's own reads are proven in ProjectMenu.test.tsx; here, only where the sidebar offers it.
const environmentOpened = vi.hoisted(() => vi.fn());
vi.mock("../lib/project-environment", () => ({ useProjectEnvironment: () => ({ open: fixture.environment ? environmentOpened : null, dialog: null }) }));
vi.mock("./ui", async (importOriginal) => {
  const { cloneElement } = await import("react");
  return {
    ...(await importOriginal<typeof import("./ui")>()),
    Tooltip: ({ children, render }: { children: ReactNode; render?: ReactElement }) => (render ? cloneElement(render, undefined, children) : children),
  };
});

import { ALL_WORKSPACES, useLayout } from "../lib/layout";
import { openThread, useRouter } from "../lib/router";
import { useUi } from "../lib/ui";
import { useWindow } from "../lib/window";
import { syncWindowAppearance } from "../lib/window-appearance";
import { Sidebar } from "./Sidebar";
import { core } from "../lib/rpc";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  fixture.projects = [];
  fixture.workspace = undefined;
  fixture.threads = [];
  fixture.tasks = undefined;
  fixture.account = undefined;
  fixture.environment = undefined;
  fixture.trees = undefined;
  fixture.holdsUnreadBack = undefined;
  localStorage.clear();
  useWindow.setState({ fullscreen: false });
  useLayout.setState({ collapsed: [], workspace: ALL_WORKSPACES, sidebarOpen: true, pinnedOnly: false, hiddenWorkspaces: [] });
  useRouter.setState({ route: { view: "newthread" }, history: [], future: [], threadIds: [] });
});

const mountSidebar = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Sidebar />
    </QueryClientProvider>,
  );

const ago = (days: number) => Date.now() - days * 86_400_000;
it("marks missing subagent updates with a neutral dashed circle", async () => {
  fixture.threads = [
    {
      id: "legacy-child",
      title: "Legacy child",
      projectId: WORKSPACE_ID,
      agent: "opencode",
      activity: "idle",
      unread: false,
      session: { status: "idle", message: null },
      pinnedAt: null,
      snoozedUntil: null,
      lastActivityAt: 1,
      parentThreadId: "parent",
      parentRelation: "subagent",
      subagent: { status: "no_updates", agentType: null, toolCallId: null, startedAt: 1, endedAt: 2, stoppable: false },
    },
  ];
  fixture.threads.unshift({ ...fixture.threads[0]!, id: "parent", title: "Parent", parentThreadId: null, parentRelation: null, subagent: undefined });
  useRouter.setState({ route: { view: "thread", threadId: "legacy-child" } });
  mountSidebar();
  const mark = await screen.findByRole("img", { name: "No updates" });
  expect(mark.querySelector("circle[stroke-dasharray]")).not.toBeNull();
  expect(mark.className).not.toContain("text-bad");
});

const open = (threadId: string) => {
  useLayout.setState({ sidebarOpen: true });
  useRouter.setState({ route: { view: "thread", threadId } });
  mountSidebar();
};

it("keeps the sidebar and keyboard order visible during a thread switch", async () => {
  fixture.threads = [
    {
      id: "one",
      title: "First",
      projectId: WORKSPACE_ID,
      agent: "codex",
      activity: "idle",
      unread: false,
      session: { status: "idle", message: null },
      pinnedAt: null,
      snoozedUntil: null,
      lastActivityAt: Date.now() - 1000,
    },
    {
      id: "two",
      title: "Second",
      projectId: WORKSPACE_ID,
      agent: "codex",
      activity: "idle",
      unread: false,
      session: { status: "idle", message: null },
      pinnedAt: null,
      snoozedUntil: null,
      lastActivityAt: Date.now() - 2000,
    },
  ];
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["one", "two"]));
  const implementation = vi.mocked(core.call).getMockImplementation()!;
  vi.mocked(core.call).mockImplementation(() => new Promise(() => {}));
  try {
    act(() => useRouter.setState({ route: { view: "thread", threadId: "two" } }));
    expect(screen.queryByText("Loading threads…")).toBeNull();
    expect(useUi.getState().threadOrder).toEqual(["one", "two"]);
    expect(screen.getByText("First")).toBeTruthy();
  } finally {
    vi.mocked(core.call).mockImplementation(implementation);
  }
});

it("fetches another child page and keeps rows while loading", async () => {
  const parent = {
    id: "parent",
    title: "Parent",
    projectId: WORKSPACE_ID,
    agent: "claude",
    activity: "idle",
    unread: false,
    session: { status: "idle", message: null },
    pinnedAt: null,
    snoozedUntil: null,
    lastActivityAt: Date.now() - 1000,
    createdAt: 0,
  } as const;
  const children = Array.from({ length: 20 }, (_, i) => ({
    ...parent,
    id: `child-${i}`,
    title: `Child ${i}`,
    parentThreadId: parent.id,
    parentRelation: "started" as const,
    createdAt: i,
    activity: i === 0 ? ("running" as const) : ("idle" as const),
  }));
  fixture.threads = [parent, ...children];
  const implementation = vi.mocked(core.call).getMockImplementation()!;
  let release: (() => void) | undefined;
  vi.mocked(core.call).mockImplementation(async (method, params) => {
    if (method !== "threads.list") return implementation(method, params);
    const list = params as RpcParams<"threads.list">;
    if (list.childLimits?.[parent.id] === 17)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    const shown = [...children].reverse().filter((child, index) => index < (list.childLimits?.[parent.id] ?? 5) || child.activity === "running");
    return [{ ...parent, hiddenChildren: children.length - shown.length }, ...shown] as never;
  });
  try {
    mountSidebar();
    await screen.findByRole("button", { name: "Show 14 more in Parent" });
    expect(useUi.getState().threadOrder).toEqual(["parent", "child-19", "child-18", "child-17", "child-16", "child-15", "child-0"]);
    fireEvent.click(screen.getByRole("button", { name: "Show 14 more in Parent" }));
    expect(screen.getByText("Child 19")).toBeTruthy();
    await waitFor(() => expect(release).toBeTypeOf("function"));
    await act(async () => release!());
    await screen.findByRole("button", { name: "Show 2 more in Parent" });
    expect(useUi.getState().threadOrder).toHaveLength(19);
  } finally {
    vi.mocked(core.call).mockImplementation(implementation);
  }
});

it("heads the sidebar with its toggle, then Back and Forward, with no wordmark, and leads the screens with New thread, lit while its screen is open", () => {
  fixture.projects = [{ id: "notes", name: "notes", rootPath: "/projects/notes" }];
  useLayout.setState({ workspace: "notes" });
  useRouter.setState({ route: { view: "tasks" } });
  mountSidebar();
  const header = screen.getByRole("button", { name: "Toggle sidebar" }).closest("header")!;
  expect(screen.queryByRole("img", { name: "OpenOrc" })).toBeNull();
  expect(screen.queryByRole("group", { name: "Window" })).toBeNull();
  expect(
    within(header)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Toggle sidebar", "Back", "Forward"]);
  const screens = screen.getByRole("navigation", { name: "Screens" });
  const newThread = within(screens).getAllByRole("button")[0]!;
  expect(newThread.textContent).toBe("New thread");
  expect(newThread.getAttribute("aria-current")).toBeNull();
  fireEvent.click(newThread);
  expect(useRouter.getState().route).toEqual({ view: "newthread", projectId: "notes" });
  expect(newThread.getAttribute("aria-current")).toBe("page");
});

it("heads Workspaces with Add project alone until there is a project", () => {
  mountSidebar();
  const head = screen.getByRole("button", { name: "Add project" }).parentElement!;
  expect(
    within(head)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Add project"]);
});

it("heads Workspaces with the app's one search, Add project and the filter", () => {
  fixture.projects = [{ id: "notes", name: "notes", rootPath: "/projects/notes" }];
  mountSidebar();
  const head = screen.getByRole("button", { name: "Search" }).parentElement!;
  expect(
    within(head)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Search", "Add project", "Filter threads"]);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  expect(useUi.getState()).toMatchObject({ palette: true, paletteMode: "all" });
});

const screens = () => screen.getByRole("navigation", { name: "Screens" });

const switcher = () => screen.getByRole("button", { name: /^Switch list/ });
const pickList = async (name: string | RegExp) => {
  fireEvent.click(switcher());
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
};

it("switches the list between project threads and Orclings from its name, remembering the project thread", async () => {
  open("notes");
  expect(screen.getByRole("region", { name: "Workspaces" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Orclings" })).toBeNull();
  expect(switcher().textContent).toBe("My workspaces");
  await pickList(/^Orclings/);
  expect(useRouter.getState().route).toEqual({ view: "thread", threadId: "rini-home" });
  expect(screen.queryByRole("region", { name: "Workspaces" })).toBeNull();
  expect(screen.getByRole("region", { name: "Orclings" })).toBeTruthy();
  expect(switcher().textContent).toBe("Orclings");
  // Their head carries their tools, and they are off the screens.
  expect(screen.getByRole("button", { name: "New Orcling" })).toBeTruthy();
  expect(within(screens()).queryByRole("button", { name: "Orclings" })).toBeNull();
  await pickList("My workspaces");
  expect(useRouter.getState().route).toEqual({ view: "thread", threadId: "notes" });
  expect(screen.getByRole("region", { name: "Workspaces" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Orclings" })).toBeNull();
});

it("opens a new thread when the list leaves the Orclings from an initial Orcling chat", async () => {
  open("rini-home");
  await pickList("My workspaces");
  expect(useRouter.getState().route).toMatchObject({ view: "newthread" });
  expect(screen.queryByRole("region", { name: "Orclings" })).toBeNull();
});

it("names the app's screens as rows after New thread, each with its icon, marking the open one as current", () => {
  open("notes");
  expect(
    within(screens())
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["New thread", "Dashboard", "Tasks", "Pull requests", "Automations"]);
  expect(
    within(screens())
      .getAllByRole("button")
      .every((row) => row.querySelector("svg")),
  ).toBe(true);
  fireEvent.click(within(screens()).getByRole("button", { name: "Automations" }));
  expect(useRouter.getState().route).toEqual({ view: "scheduled" });
  expect(within(screens()).getByRole("button", { name: "Automations" }).getAttribute("aria-current")).toBe("page");
  expect(within(screens()).getByRole("button", { name: "Tasks" }).getAttribute("aria-current")).toBeNull();
});

it("counts on Tasks only what waits on the person: a run's approval, a proposal or a review, and keeps no Inbox", () => {
  fixture.tasks = [{ status: "review" }, { status: "proposed" }, { status: "backlog" }, { status: "in_progress", approval: "Run pnpm install" }, { status: "in_progress" }];
  mountSidebar();
  const tasks = within(screens()).getByRole("button", { name: "Tasks, 3 waiting" });
  expect(tasks.textContent).toBe("Tasks3");
  expect(within(screens()).getByRole("button", { name: "Automations" }).querySelector(".sidebar-count")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Inbox/ })).toBeNull();
  fireEvent.click(tasks);
  expect(useRouter.getState().route).toEqual({ view: "tasks" });
  expect(within(screens()).getByRole("button", { name: "Tasks, 3 waiting" }).getAttribute("aria-current")).toBe("page");
});

it("caps a screen's count at 99+", () => {
  fixture.tasks = Array.from({ length: 120 }, () => ({ status: "review" }));
  mountSidebar();
  expect(within(screens()).getByRole("button", { name: "Tasks, 120 waiting" }).querySelector(".sidebar-count")?.textContent).toBe("99+");
});

const group = (name: string) => screen.getByRole("region", { name });
const label = (name: string) => within(group(name)).getAllByRole("button")[0]!;
const rowTitles = (region: HTMLElement) => [...region.querySelectorAll(".thread-preview-title")].map((title) => title.textContent);

/** The sidebar's own styles in the page for as long as `run` takes. */
async function withSidebarStyles(run: () => Promise<void>) {
  const styles = document.createElement("style");
  styles.textContent = ["sidebar.css", "resolved.css"].map((file) => readFileSync(`src/renderer/src/styles/${file}`, "utf8")).join("\n");
  document.head.append(styles);
  try {
    await run();
  } finally {
    Reflect.deleteProperty(window.openorc, "syncWindowAppearance");
    delete document.documentElement.dataset.transparentSidebar;
    styles.remove();
  }
}

it("sticks each project's label to the list's top on the sidebar's own ground, which over the window's blur it takes only while rows pass under it", async () => {
  projectThreads();
  await withSidebarStyles(async () => {
    mountSidebar();
    await screen.findByRole("button", { name: /Other notes/ });
    const head = group("First project").querySelector<HTMLElement>(".sidebar-project-head")!;
    expect(getComputedStyle(head)).toMatchObject({ position: "sticky", top: "0px", zIndex: "1", backgroundColor: "var(--sidebar)" });
    // A row the keyboard reaches scrolls into view clear of the label.
    expect(getComputedStyle(document.querySelector(".sidebar-list-view > .browser-threads")!).scrollPaddingTop).toBe("28px");
    // Turned on the way the app does it, so the label answers to the flag the page really carries.
    Object.assign(window.openorc, { syncWindowAppearance: async () => ({ supported: true, enabled: true, reducedTransparency: false }) });
    syncWindowAppearance("dark");
    await waitFor(() => expect(getComputedStyle(head).backgroundColor).toBe("rgba(0, 0, 0, 0)"));
    head.setAttribute("data-stuck", "");
    expect(getComputedStyle(head).backgroundColor).toBe("var(--sidebar)");
  });
});

it("lets the list's drop tint and ring show past a label at rest, and lays them over the ground of the one stuck over rows", async () => {
  projectThreads();
  await withSidebarStyles(async () => {
    mountSidebar();
    await screen.findByRole("button", { name: /Other notes/ });
    document.querySelector(".sidebar-list-view > .browser-threads")!.setAttribute("data-drop", "true");
    const head = group("First project").querySelector<HTMLElement>(".sidebar-project-head")!;
    expect(getComputedStyle(head).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    head.setAttribute("data-stuck", "");
    expect(getComputedStyle(head)).toMatchObject({ backgroundColor: "var(--sidebar)", boxShadow: "inset 0 1px 0 var(--accent)" });
    expect(getComputedStyle(head).backgroundImage).toContain("var(--drop-tint)");
  });
});

it("marks the label stuck over the scrolled list, starts the list's fade and top line under it, and names a row under it as past the top", async () => {
  projectThreads();
  fixture.threads.find((thread) => thread.id === "regular")!.unread = true;
  // The list's view starts at 100 and is scrolled 200 down: the first project began above it, its label is stuck over
  // the top and its unread row has slid under that label; the second project's label sits in its own place.
  const place = (element: Element): [number, number] => {
    if (element.matches(".sidebar-list-view > .browser-threads")) return [100, 400];
    const project = element.closest(".sidebar-project");
    const first = project?.getAttribute("aria-label") === "First project";
    if (element === project) return first ? [-100, 290] : [300, 600];
    if (element.matches(".sidebar-project-head")) return first ? [100, 128] : [300, 328];
    return element.matches('[data-row="regular"]') ? [110, 140] : [0, 0];
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [top, bottom] = place(this);
    return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".browser-threads") ? 200 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  try {
    await withSidebarStyles(async () => {
      mountSidebar();
      await screen.findByRole("button", { name: /Other notes/ });
      act(() => void fireEvent.scroll(document.querySelector(".sidebar-list-view > .browser-threads")!));
      expect(group("First project").querySelector(".sidebar-project-head")!.hasAttribute("data-stuck")).toBe(true);
      expect(group("Second project").querySelector(".sidebar-project-head")!.hasAttribute("data-stuck")).toBe(false);
      expect(document.querySelector<HTMLElement>(".sidebar-list-view")!.style.getPropertyValue("--head-cover")).toBe("28px");
      const above = document.querySelector<HTMLElement>('.sidebar-edge-line[data-edge="above"]')!;
      expect(above.textContent).toContain("Regular notes");
      expect(getComputedStyle(above).top).toBe("var(--head-cover, 0px)");
      // The list's mask keeps what the label covers whole, and its top fade starts under it.
      const mask = getComputedStyle(document.querySelector(".sidebar-list-view > .browser-threads")!).maskImage.replace(/\s+/g, " ");
      expect(mask).toContain("#000 var(--head-cover, 0px), transparent var(--head-cover, 0px), transparent calc(var(--head-cover, 0px) + var(--edge-top))");
    });
  } finally {
    vi.restoreAllMocks();
  }
});

it("groups the threads under each project in the order projects come, an empty project too, with no project line on the rows", async () => {
  projectThreads();
  fixture.projects.push({ id: "three", name: "Third project", rootPath: "/projects/three" });
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  expect([...document.querySelectorAll(".sidebar-project")].map((section) => section.getAttribute("aria-label"))).toEqual(["First project", "Second project", "Third project"]);
  expect(rowTitles(group("First project"))).toEqual(["Regular notes"]);
  expect(rowTitles(group("Second project"))).toEqual(["Other notes"]);
  expect(rowTitles(group("Third project"))).toEqual([]);
  expect(group("First project").querySelector(".thread-preview-project")).toBeNull();
  // Pinned threads lead in their own group, naming their project; No project shows only once it holds threads.
  expect(rowTitles(screen.getByRole("button", { name: "Pinned" }).closest(".sidebar-section") as HTMLElement)).toEqual(["Pinned notes"]);
  expect(screen.getByRole("button", { name: /Pinned notes/ }).getAttribute("data-tip-detail")).toContain(" · First project · ");
  expect(screen.queryByRole("region", { name: "No project" })).toBeNull();
});

it("starts a new thread in a project from its label, and adds a project from the Workspaces head, its one way in", async () => {
  projectThreads();
  mountSidebar();
  fireEvent.click(await screen.findByRole("button", { name: "New thread in Second project" }));
  expect(useRouter.getState().route).toEqual({ view: "newthread", projectId: "two" });
  expect(screen.getAllByRole("button", { name: "Add project" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Add project" }));
  expect(useUi.getState().importProject).toBe(true);
  act(() => useUi.getState().setImportProject(false));
});

it("reads No projects yet with no projects, keeping Add project in the head", async () => {
  mountSidebar();
  expect(await screen.findByText("No projects yet.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add project" }));
  expect(useUi.getState().importProject).toBe(true);
  act(() => useUi.getState().setImportProject(false));
});

it("leads each project's label with its mark, and No project's with the globe", async () => {
  projectThreads();
  fixture.threads.push({ ...fixture.threads[0]!, id: "loose", title: "Loose notes", projectId: WORKSPACE_ID, pinnedAt: null });
  mountSidebar();
  await screen.findByRole("button", { name: /Loose notes/ });
  for (const name of ["First project", "Second project", "No project"]) {
    const mark = label(name).firstElementChild!;
    expect(mark.classList.contains("sidebar-project-mark")).toBe(true);
    expect(mark.querySelector("svg, img")).not.toBeNull();
  }
  expect(label("No project").querySelector('.sidebar-project-mark [data-icon="Globe"]')).not.toBeNull();
  expect(label("First project").querySelector(".sidebar-project-mark .project-cube")).not.toBeNull();
});

it("reaches a project's actions from a button at its label's end, with the keyboard as with a click", async () => {
  projectThreads();
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  const more = screen.getByRole("button", { name: "More for Second project" });
  more.focus();
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent?.trim())).toEqual([
    "New thread",
    "New task",
    "Choose icon…",
    "Threads",
    "Resolve all threads…",
    "Project settings",
    "Remove project…",
  ]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Project settings" }));
  expect(useRouter.getState().route).toEqual({ view: "project", projectId: "two" });
});

it("opens a project's own actions from a right click on its label", async () => {
  projectThreads();
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  fireEvent.contextMenu(label("Second project"));
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent?.trim())).toEqual([
    "New thread",
    "New task",
    "Choose icon…",
    "Threads",
    "Resolve all threads…",
    "Project settings",
    "Remove project…",
  ]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Project settings" }));
  expect(useRouter.getState().route).toEqual({ view: "project", projectId: "two" });
});

it("offers a cloud project's environment in its menu where the space's server keeps one", async () => {
  projectThreads();
  fixture.environment = true;
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  fireEvent.contextMenu(label("Second project"));
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent?.trim())).toEqual([
    "New thread",
    "Environment…",
    "New task",
    "Choose icon…",
    "Threads",
    "Resolve all threads…",
    "Project settings",
    "Remove project…",
  ]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Environment…" }));
  expect(environmentOpened).toHaveBeenCalledOnce();
});

it("folds a project's group and keeps the fold, holding the open thread, and counts what in it waits on the person", async () => {
  projectThreads();
  fixture.threads.push({ ...fixture.threads[1]!, id: "asks", title: "Asks you", activity: "waiting" }, { ...fixture.threads[1]!, id: "works", title: "Works", activity: "running" });
  useRouter.setState({ route: { view: "thread", threadId: "regular" } });
  const view = mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  expect(label("First project").getAttribute("aria-label")).toBe("First project, 1 waiting");
  expect(label("Second project").getAttribute("aria-label")).toBe("Second project");
  fireEvent.click(label("First project"));
  expect(label("First project").getAttribute("aria-expanded")).toBe("false");
  expect(rowTitles(group("First project"))).toEqual(["Regular notes"]);
  expect(useLayout.getState().collapsed).toContain("project:one");
  view.unmount();
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  expect(label("First project").getAttribute("aria-expanded")).toBe("false");
});

it("pages a long group with Show N more", async () => {
  projectThreads();
  const base = fixture.threads[3]!;
  fixture.threads = Array.from({ length: 17 }, (_, index) => ({ ...base, id: `t${index}`, title: `Thread ${index}`, lastActivityAt: Date.now() - index * 1000 }));
  mountSidebar();
  await screen.findByRole("button", { name: /Thread 0/ });
  expect(rowTitles(group("Second project"))).toHaveLength(4);
  fireEvent.click(within(group("Second project")).getByRole("button", { name: "Show 13 more" }));
  expect(rowTitles(group("Second project"))).toHaveLength(14);
  fireEvent.click(within(group("Second project")).getByRole("button", { name: "Show 3 more" }));
  expect(rowTitles(group("Second project"))).toHaveLength(17);
  expect(within(group("Second project")).queryByRole("button", { name: /^Show \d+ more$/ })).toBeNull();
});

it("lists Cloud among Settings' sections for a Pro person only, whose OpenOrc Cloud it sets up", () => {
  useRouter.setState({ route: { view: "settings" }, history: [] });
  const cloud = () => within(screen.getByRole("navigation", { name: "Settings" })).queryByRole("button", { name: "Cloud" });
  const signedIn = { state: "signed-in", email: "sam@example.com", name: "Sam Reed", image: null } as const;
  fixture.account = { ...signedIn, plan: { pro: false } };
  const free = mountSidebar();
  expect(cloud()).toBeNull();
  free.unmount();
  fixture.account = { ...signedIn, plan: { pro: true } };
  mountSidebar();
  expect(cloud()).not.toBeNull();
});

it("goes back to All projects when the chosen project is no longer listed", async () => {
  projectThreads();
  useLayout.setState({ workspace: "gone" });
  mountSidebar();
  await waitFor(() => expect(useLayout.getState().workspace).toBe(ALL_WORKSPACES));
});

it("lists Settings' sections in place of the screens and threads, then goes back to the screen Settings was opened from", () => {
  useRouter.setState({ route: { view: "settings", section: "slack" }, history: [{ view: "tasks" }, { view: "settings" }] });
  mountSidebar();
  const sections = screen.getByRole("navigation", { name: "Settings" });
  expect(
    within(sections)
      .getAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual(["Usage", "Connections", "Account", "Slack", "Phone", "Skills", "Connectors", "Devices", "Computer use", "Appearance", "General", "Memory & models", "Data"]);
  expect(within(sections).getByRole("button", { name: "Slack" }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("navigation", { name: "Screens" })).toBeNull();
  // The head names Settings and leaves it; the foot's gear is the way out too while Settings is open.
  const [head, foot] = screen.getAllByRole("button", { name: "Close Settings" });
  expect(head!.textContent).toBe("Settings");
  expect(within(screen.getByRole("contentinfo")).getByRole("button", { name: "Close Settings" })).toBe(foot);
  expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  // The thread list waits underneath, so its loaded pages and scroll survive the visit.
  expect(screen.getByRole("region", { name: "Workspaces", hidden: true })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Workspaces" })).toBeNull();

  fireEvent.click(within(sections).getByRole("button", { name: "Appearance" }));
  expect(useRouter.getState().route).toEqual({ view: "settings", section: "appearance" });

  fireEvent.click(head!);
  expect(useRouter.getState().route).toEqual({ view: "tasks" });
  expect(screen.queryByRole("navigation", { name: "Settings" })).toBeNull();
  expect(screen.getByRole("navigation", { name: "Screens" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close Settings" })).toBeNull();
  expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
});

it("leaves Settings from the foot for the screen it was opened from", () => {
  useRouter.setState({ route: { view: "settings", section: "slack" }, history: [{ view: "tasks" }, { view: "settings" }] });
  mountSidebar();
  fireEvent.click(within(screen.getByRole("contentinfo")).getByRole("button", { name: "Close Settings" }));
  expect(useRouter.getState().route).toEqual({ view: "tasks" });
});

it("goes back to a new thread when Settings was opened first", () => {
  useRouter.setState({ route: { view: "settings" } });
  mountSidebar();
  fireEvent.click(screen.getAllByRole("button", { name: "Close Settings" })[0]!);
  expect(useRouter.getState().route).toEqual({ view: "newthread" });
});

it("keeps account usage beside Settings in the footer and no update while none waits", () => {
  mountSidebar();
  const footer = screen.getByRole("contentinfo");
  expect(
    within(footer)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Account usage", "Settings"]);
});

it.each([
  ["Automations", "scheduled"],
  ["Settings", "settings"],
])("dismisses compact navigation after choosing %s", (name, destination) => {
  const matchMedia = window.matchMedia;
  window.matchMedia = (query) => ({ ...matchMedia(query), matches: query === "(max-width: 900px)" });
  try {
    useRouter.setState({ history: [{ view: "tasks" }], future: [{ view: "settings" }] });
    mountSidebar();
    fireEvent.click(screen.getByRole("button", { name }));
    expect(useRouter.getState().route.view).toBe(destination);
    expect(useLayout.getState().sidebarOpen).toBe(false);
  } finally {
    window.matchMedia = matchMedia;
  }
});

it("leaves nothing of itself to reach or read while hidden", () => {
  useLayout.setState({ sidebarOpen: false });
  mountSidebar();
  const aside = document.querySelector("aside")!;
  expect(aside.getAttribute("aria-hidden")).toBe("true");
  expect(aside.hasAttribute("inert")).toBe(true);
  expect(screen.queryByRole("navigation", { name: "Screens" })).toBeNull();
});

function projectThreads() {
  fixture.projects = [
    { id: "one", name: "First project", rootPath: "/projects/one" },
    { id: "two", name: "Second project", rootPath: "/projects/two" },
  ];
  fixture.threads = [
    { id: "pinned", title: "Pinned notes", projectId: "one", pinnedAt: 1, snoozedUntil: null },
    { id: "regular", title: "Regular notes", projectId: "one", pinnedAt: null, snoozedUntil: null },
    { id: "snoozed", title: "Snoozed notes", projectId: "one", pinnedAt: null, snoozedUntil: Date.now() + 60_000 },
    { id: "other", title: "Other notes", projectId: "two", pinnedAt: null, snoozedUntil: null },
  ].map((thread) => ({ ...thread, agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, lastActivityAt: Date.now() }));
}

function dayThreads() {
  fixture.projects = [{ id: "one", name: "First project", rootPath: "/projects/one" }];
  fixture.threads = [
    { id: "recent", title: "Recent notes", lastActivityAt: Date.now() - 1000 },
    { id: "yesterday", title: "Yesterday's notes", lastActivityAt: ago(1) },
    { id: "week", title: "This week's notes", lastActivityAt: ago(3) },
    { id: "older", title: "Old notes", lastActivityAt: ago(30) },
  ].map((thread) => ({ ...thread, projectId: "one", agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null }));
}

const section = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-expanded");

it("keeps a project's waiting threads in its count past the loaded pages", async () => {
  fixture.projects = [
    { id: "one", name: "First project", rootPath: "/projects/one" },
    { id: "two", name: "Second project", rootPath: "/projects/two" },
  ];
  const base = { agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null } as const;
  fixture.threads = [
    ...Array.from({ length: 14 }, (_, index) => ({ ...base, id: `yesterday-${index}`, title: `Yesterday's notes ${index}`, projectId: "one", lastActivityAt: ago(1) - index })),
    { ...base, id: "waiting", title: "Waiting on you", projectId: "one", lastActivityAt: ago(1) - 100, activity: "waiting" as const },
    { ...base, id: "asks", title: "Asks a question", projectId: "two", lastActivityAt: ago(1) - 1000, activity: "waiting" as const },
    { ...base, id: "unread", title: "Unread result", projectId: "two", lastActivityAt: ago(1) - 2000, unread: true },
  ];
  useLayout.setState({ collapsed: ["project:one", "project:two"] });
  mountSidebar();
  await waitFor(() => expect(label("First project").getAttribute("aria-label")).toBe("First project, 1 waiting"));
  expect(label("Second project").getAttribute("aria-label")).toBe("Second project, 1 waiting");
  expect(useUi.getState().threadOrder).toEqual([]);
});

it("lists every thread from the last day and yesterday in its project, and the older ones in its Resolved", async () => {
  dayThreads();
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["recent", "yesterday"]));
  expect(section("Resolved")).toBe("false");
  expect(screen.queryByRole("button", { name: /This week's notes|Old notes/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Recent" })).toBeNull();
});

it("keeps the open thread in view inside a folded Resolved without unfolding it", async () => {
  dayThreads();
  useRouter.setState({ route: { view: "thread", threadId: "older" } });
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["recent", "yesterday", "older"]));
  expect(section("Resolved")).toBe("false");
  expect(screen.getByRole("button", { name: /Old notes/ }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("button", { name: /This week's notes/ })).toBeNull();
});

it("leads with pinned threads however long ago they last worked", async () => {
  dayThreads();
  fixture.threads[3]!.pinnedAt = 1;
  useLayout.setState({ collapsed: ["resolved-open:one"] });
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["older", "recent", "yesterday", "week"]));
  expect(section("Pinned")).toBe("true");
  expect(screen.getAllByRole("button", { name: /Old notes/ })).toHaveLength(1);
});

it("keeps freshness and place in the hover facts, the pull request as a mark, and activity words off the row", async () => {
  dayThreads();
  const [recent, yesterday] = fixture.threads;
  fixture.threads = [
    { ...recent!, workspaceMode: "current", branch: "main", activity: "running" },
    { ...yesterday!, workspaceMode: "worktree", branch: "feature/notes", prUrl: "https://github.com/example/app/pull/8", prState: "merged" },
  ];
  mountSidebar();
  const checkout = await screen.findByRole("button", { name: /Recent notes/ });
  expect(checkout.textContent).toBe("Recent notes");
  expect(checkout.getAttribute("data-tip-detail")).toMatch(/^(now|\d+(m|h|d|w|mo|y)) · This Mac · main$/);
  const worktree = await screen.findByRole("button", { name: /Yesterday's notes/ });
  expect(worktree.getAttribute("data-tip-detail")).toContain(" · Worktree · feature/notes · #8 merged");
  expect(worktree.getAttribute("aria-description")).toContain(worktree.getAttribute("data-tip-detail"));
  const pull = within(worktree).getByRole("img", { name: "Pull request #8, merged" });
  expect(pull.textContent).toBe("");
  expect(pull.getAttribute("data-mark")).toBe("merged");
});

it("leads the title line with what the thread needs or is doing", async () => {
  dayThreads();
  fixture.threads[0] = { ...fixture.threads[0]!, activity: "running" };
  fixture.threads[1] = { ...fixture.threads[1]!, activity: "waiting" };
  mountSidebar();
  const row = await screen.findByRole("button", { name: /Recent notes/ });
  expect(row.querySelector(".thread-lead-slot [aria-label='Working']")).not.toBeNull();
  const asking = screen.getByRole("button", { name: /Yesterday's notes/ });
  expect(asking.querySelector(".thread-lead-slot [aria-label='Needs you']")).not.toBeNull();
});

it("reads on by itself until every group is whole, then pages a project's Resolved when asked", async () => {
  projectThreads();
  const base = fixture.threads[1]!;
  fixture.threads = [
    ...Array.from({ length: 15 }, (_, index) => ({
      ...base,
      id: `today-${index}`,
      title: `Today ${index}`,
      projectId: index % 2 ? "one" : "two",
      createdAt: Date.now() - (index + 1) * 1000,
      lastActivityAt: Date.now() - (index + 1) * 1000,
    })),
    ...Array.from({ length: 30 }, (_, index) => ({ ...base, id: `old-${index}`, title: `Old ${index}`, lastActivityAt: ago(30) - index * 1000 })),
  ];
  const shown = (project: number) => Array.from({ length: 15 }, (_, index) => `today-${index}`).filter((_, index) => index % 2 === project);
  const [first, second] = [shown(1).slice(0, 4), shown(0).slice(0, 4)];
  const today = [...first, ...second];
  // The old threads are the first project's, so they list in its Resolved, before the second project's rows.
  const withOld = (count: number) => [...first, ...Array.from({ length: count }, (_, index) => `old-${index}`), ...second];
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(today));
  expect(within(group("First project")).getByRole("button", { name: "Show 3 more" })).toBeTruthy();
  expect(within(group("Second project")).getByRole("button", { name: "Show 4 more" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load more threads" })).toBeNull();
  fireEvent.click(within(group("First project")).getByRole("button", { name: "Resolved" }));
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(withOld(5)));
  for (const count of [17, 29, 30]) {
    fireEvent.click(await screen.findByRole("button", { name: "Load more threads" }));
    await waitFor(() => expect(useUi.getState().threadOrder).toEqual(withOld(count)));
  }
  expect(screen.queryByRole("button", { name: "Load more threads" })).toBeNull();
  expect(within(group("Second project")).queryByRole("button", { name: /Old/ })).toBeNull();
});

it("keeps the pinned filter, and lists resolved threads in Resolved rather than a filter", async () => {
  projectThreads();
  const base = fixture.threads[0]!;
  fixture.threads = [
    ...Array.from({ length: 14 }, (_, index) => ({ ...base, id: `new-${index}`, title: `New ${index}`, createdAt: index + 2, lastActivityAt: Date.now() - (20 - index) * 1000, pinnedAt: null })),
    { ...base, createdAt: 1, lastActivityAt: 1 },
    { ...base, id: "archived", title: "Archived notes", archivedAt: 20, createdAt: 16, pinnedAt: null },
    { ...base, id: "home", title: "Removed project notes", projectId: "removed", createdAt: 100 },
    { ...base, id: "rini-home", title: "Private companion", projectId: WORKSPACE_ID, createdAt: 101 },
  ];
  mountSidebar();
  await screen.findByRole("button", { name: /New 13/ });
  expect(screen.queryByRole("button", { name: /Removed project notes|Private companion/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Filter threads/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Pinned threads" }));
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["pinned"]));
  expect(screen.queryByRole("button", { name: "Resolved" })).toBeNull();
  expect(screen.queryByRole("region", { name: "First project" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Filter threads/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "All threads" }));
  await screen.findByRole("button", { name: /New 13/ });
  expect(screen.queryByRole("button", { name: /Archived notes/ })).toBeNull();
  fireEvent.click(within(group("First project")).getByRole("button", { name: "Resolved" }));
  await within(group("First project")).findByRole("button", { name: /Archived notes/ });
  expect(useUi.getState().threadOrder.at(-1)).toBe("archived");
});

const drawnProjects = () => [...document.querySelectorAll(".sidebar-project")].map((section) => section.getAttribute("aria-label"));

it("hides a workspace unticked in the filter, keeping the menu open, and names how many are hidden", async () => {
  projectThreads();
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  fireEvent.click(screen.getByRole("button", { name: "Filter threads" }));
  expect((await screen.findAllByRole("menuitemcheckbox")).map((item) => item.textContent)).toEqual(["Subagents", "First project", "Second project"]);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "First project" }));
  await waitFor(() => expect(drawnProjects()).toEqual(["Second project"]));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(screen.getByRole("menuitemcheckbox", { name: "First project" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("menuitemcheckbox", { name: "Second project" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("button", { name: /Regular notes|Pinned notes/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Filter threads: 1 workspace hidden" }).classList).toContain("text-accent-ink");
  expect(useLayout.getState().hiddenWorkspaces).toEqual(["one"]);
});

it("shows a workspace added after others were hidden, and forgets a hidden one that no longer exists", async () => {
  projectThreads();
  useLayout.setState({ hiddenWorkspaces: ["one", "removed"] });
  fixture.projects.push({ id: "three", name: "Third project", rootPath: "/projects/three" });
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  expect(drawnProjects()).toEqual(["Second project", "Third project"]);
  await waitFor(() => expect(useLayout.getState().hiddenWorkspaces).toEqual(["one"]));
});

it("draws nothing under the head when every workspace is hidden", async () => {
  projectThreads();
  useLayout.setState({ hiddenWorkspaces: ["one", "two"] });
  mountSidebar();
  await screen.findByRole("button", { name: "Filter threads: 2 workspaces hidden" });
  await waitFor(() => expect(screen.queryByText("Loading threads…")).toBeNull());
  expect(drawnProjects()).toEqual([]);
  expect(screen.queryByRole("button", { name: /Resolved|Pinned|Snoozed/ })).toBeNull();
  expect(document.querySelector(".browser-empty")).toBeNull();
});

/** A drag as the browser carries it, for jsdom, which has no DataTransfer. */
function dragData() {
  const data = new Map<string, string>();
  return {
    effectAllowed: "all",
    dropEffect: "none",
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
  };
}

/** Drags the row named `name` onto `onto` and lets go there. */
function drag(name: RegExp, onto: Element): void {
  const dataTransfer = dragData();
  fireEvent.dragStart(screen.getByRole("button", { name }), { dataTransfer });
  fireEvent.dragOver(onto, { dataTransfer });
  fireEvent.drop(onto, { dataTransfer });
  fireEvent.dragEnd(screen.getByRole("button", { name }), { dataTransfer });
}

/** Every thread update sent to the core, in order. */
const updates = () =>
  vi
    .mocked(core.call)
    .mock.calls.filter(([method]) => method === "threads.update")
    .map(([, params]) => params);

it("resolves a thread dropped on its project's Resolved and reopens a resolved one dropped on the list", async () => {
  dayThreads();
  useLayout.setState({ collapsed: ["resolved-open:one"] });
  mountSidebar();
  const toggle = await screen.findByRole("button", { name: "Resolved" });
  expect(toggle.textContent).toBe("Resolved");
  const drawer = toggle.parentElement!;
  await screen.findByRole("button", { name: /Old notes/ });
  // Held over Resolved, it lights as the place the thread will land.
  const dataTransfer = dragData();
  fireEvent.dragStart(screen.getByRole("button", { name: /Recent notes/ }), { dataTransfer });
  fireEvent.dragOver(drawer, { dataTransfer });
  expect(drawer.hasAttribute("data-drop")).toBe(true);
  fireEvent.dragLeave(drawer, { dataTransfer, relatedTarget: document.body });
  fireEvent.dragEnd(screen.getByRole("button", { name: /Recent notes/ }), { dataTransfer });
  expect(drawer.hasAttribute("data-drop")).toBe(false);
  drag(/Recent notes/, drawer);
  await waitFor(() => expect(updates()).toEqual([{ id: "recent", patch: { archived: true } }]));
  // Dropped back on Resolved, a resolved thread stays as it is; on the list it comes back.
  drag(/Old notes/, drawer);
  drag(/Old notes/, document.querySelector(".browser-threads")!);
  await waitFor(() =>
    expect(updates()).toEqual([
      { id: "recent", patch: { archived: true } },
      { id: "older", patch: { archived: false } },
    ]),
  );
});

it("takes the window off the open thread dropped on Resolved, so it leaves the list, and stays on one dropped back on the list", async () => {
  dayThreads();
  useRouter.setState({ route: { view: "thread", threadId: "recent" }, threadIds: ["recent"] });
  mountSidebar();
  const drawer = (await screen.findByRole("button", { name: "Resolved" })).parentElement!;
  await screen.findByRole("button", { name: /Recent notes/ });
  vi.mocked(core.call).mockClear();
  drag(/Recent notes/, drawer);
  await waitFor(() => expect(useRouter.getState()).toMatchObject({ route: { view: "newthread", projectId: "one" }, history: [{ view: "thread", threadId: "recent" }] }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /Recent notes/ })).toBeNull());
  // Opened again, a resolved thread is held in the folded Resolved; dropped back on the list it comes back, and the window stays on it.
  act(() => openThread("older"));
  await screen.findByRole("button", { name: /Old notes/ });
  drag(/Old notes/, document.querySelector(".browser-threads")!);
  await waitFor(() =>
    expect(updates()).toEqual([
      { id: "recent", patch: { archived: true } },
      { id: "older", patch: { archived: false } },
    ]),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(useRouter.getState().route).toEqual({ view: "thread", threadId: "older" });
  expect(screen.getByRole("button", { name: /Old notes/ })).toBeTruthy();
});

it("keeps snoozed threads in one shared section", async () => {
  projectThreads();
  const base = fixture.threads[0]!;
  fixture.threads = [
    { ...base, id: "running", title: "Older running thread", createdAt: 1, lastActivityAt: Date.now() - 1000, pinnedAt: null, activity: "running" },
    { ...base, id: "recent", title: "Newer recent thread", projectId: "two", createdAt: 3, pinnedAt: null },
    { ...base, id: "snoozed", title: "Snoozed thread", createdAt: 4, pinnedAt: null, snoozedUntil: Date.now() + 60_000 },
  ];
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["running", "recent"]));
  fireEvent.click(screen.getByRole("button", { name: "Snoozed 1" }));
  expect(useUi.getState().threadOrder).toEqual(["running", "recent", "snoozed"]);
});

it("prunes deleted thread folds while keeping live and project folds", async () => {
  projectThreads();
  const kept = fixture.threads[0]!.id;
  useLayout.setState({ collapsed: ["thread-open:deleted", `thread-closed:${kept}`, "project:kept"] });
  mountSidebar();
  await waitFor(() => expect(useLayout.getState().collapsed).not.toContain("thread-open:deleted"));
  expect(useLayout.getState().collapsed).toContain(`thread-closed:${kept}`);
  expect(useLayout.getState().collapsed).toContain("project:kept");
});

const dayLabels = (region: HTMLElement) => [...region.querySelectorAll(".sidebar-day-label")].map((each) => each.textContent);

/** A calendar month's heading: its name, with its year when that is not this one. */
const monthLabel = (at: number) => {
  const date = new Date(at);
  const name = date.toLocaleString("en-US", { month: "long" });
  return date.getFullYear() === new Date().getFullYear() ? name : `${name} ${date.getFullYear()}`;
};

it("keeps a project's old quiet threads in its rows under the days they last worked, and out of its Resolved, where it resolves nothing by age", async () => {
  dayThreads();
  fixture.threads[3]!.lastActivityAt = ago(45);
  fixture.projects[0]!.settings = { autoResolve: false };
  useLayout.setState({ collapsed: ["resolved-open:one"] });
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["recent", "yesterday", "week", "older"]));
  // Past yesterday, the previous 7 days, the previous 30, then each calendar month: only those that hold rows.
  expect(dayLabels(group("First project"))).toEqual(["Yesterday", "Previous 7 days", monthLabel(ago(45))]);
  // Its Resolved holds only what was put there, and its count asks for nothing by age.
  expect(await within(group("First project")).findByText("No resolved threads.")).toBeTruthy();
  expect(core.call).toHaveBeenCalledWith("threads.resolvedCount", { projectIds: ["one"], quietBefore: 0 });
});

it("lists a project's threads newest first by when they started where it sorts them so, under the days they started", async () => {
  dayThreads();
  fixture.projects[0]!.settings = { threadOrder: "created" };
  const [recent, yesterday] = fixture.threads;
  fixture.threads = [
    { ...recent!, id: "old-busy", title: "Started long ago", createdAt: ago(5), lastActivityAt: Date.now() - 1000 },
    { ...yesterday!, id: "new-quiet", title: "Started today", createdAt: Date.now() - 60_000, lastActivityAt: Date.now() - 60_000 },
  ];
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["new-quiet", "old-busy"]));
  expect(dayLabels(group("First project"))).toEqual(["Previous 7 days"]);
});

it("draws an unread sub thread under its quiet parent read only through its project's own read, and shows that parent past Show N more", async () => {
  fixture.trees = true;
  fixture.holdsUnreadBack = true;
  fixture.projects = [
    { id: "keeps", name: "Keeps project", rootPath: "/projects/keeps", settings: { autoResolve: false, threadOrder: "created" } },
    { id: "busy", name: "Busy project", rootPath: "/projects/busy" },
  ];
  const base = { agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null } as const;
  const started = { projectId: "keeps", parentThreadId: "ledger", parentRelation: "started" } as const;
  fixture.threads = [
    ...Array.from({ length: 5 }, (_, index) => ({
      ...base,
      id: `quiet-${index}`,
      title: `Quiet ${index}`,
      projectId: "keeps",
      createdAt: Date.now() - (index + 1) * 60_000,
      lastActivityAt: Date.now() - (index + 1) * 60_000,
    })),
    { ...base, id: "ledger", title: "Ledger", projectId: "keeps", createdAt: ago(10), lastActivityAt: ago(9.8) },
    // Its five newest sub threads come with it, one of them failed long ago; the unread one is older, so a core that
    // holds unread ones back keeps it.
    ...Array.from({ length: 5 }, (_, index) => ({
      ...base,
      ...started,
      id: `ledger-${index + 4}`,
      title: `Ledger · ${index + 4}`,
      createdAt: ago(9.5) + index,
      lastActivityAt: ago(9.5) + index,
      ...(index === 0 ? { session: { status: "error" as const, message: null } } : {}),
    })),
    { ...base, ...started, id: "ledger-3", title: "Ledger · 3", createdAt: ago(9.9), lastActivityAt: ago(9), unread: true },
    // The list's own pages fill with another project's newer threads and stop where Resolved starts, short of Ledger.
    ...Array.from({ length: 30 }, (_, index) => ({ ...base, id: `busy-${index}`, title: `Busy ${index}`, projectId: "busy", createdAt: ago(2) - index, lastActivityAt: ago(2) - index })),
  ];
  mountSidebar();
  // Ledger is fifth past the four newest, yet its unread sub thread keeps it out of what Show N more holds back.
  await waitFor(() => expect(rowTitles(group("Keeps project"))).toEqual(["Quiet 0", "Quiet 1", "Quiet 2", "Quiet 3", "Ledger"]));
  const keeps = group("Keeps project");
  expect(within(keeps).getByRole("button", { name: "Show 1 more" })).toBeTruthy();
  // It shows folded: neither its unread nor its failed sub thread opens it, marks its row or counts on the project.
  expect(within(keeps).getByRole("button", { name: "Expand Ledger" })).toBeTruthy();
  expect(keeps.querySelector('[data-row="ledger"] [data-mark]')).toBeNull();
  expect(label("Keeps project").getAttribute("aria-label")).toBe("Keeps project");
  fireEvent.click(within(keeps).getByRole("button", { name: "Expand Ledger" }));
  const node = (title: string) => within(keeps).getByText(title).closest(".sidebar-tree-node")!;
  expect(node("Ledger · 3").hasAttribute("data-child")).toBe(true);
  expect(node("Ledger").contains(node("Ledger · 3"))).toBe(true);
  // Opened, its paging row counts the five the core still holds back, none twice.
  expect(rowTitles(keeps).filter((title) => title?.startsWith("Ledger ·"))).toHaveLength(6);
  expect(within(keeps).queryByRole("button", { name: /^Show \d+ more in Ledger$/ })).toBeNull();
});

it("draws a pinned parent's unread sub thread under it in Pinned, never as a row of its project", async () => {
  fixture.trees = true;
  fixture.projects = [{ id: "one", name: "First project", rootPath: "/projects/one" }];
  const base = { agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null, projectId: "one" } as const;
  fixture.threads = [
    { ...base, id: "billing", title: "Billing page tidy up", createdAt: ago(3), lastActivityAt: ago(3), pinnedAt: ago(2) },
    { ...base, id: "billing-7", title: "billing-page-tidy-up · 7", parentThreadId: "billing", parentRelation: "started", createdAt: ago(1), lastActivityAt: ago(0.5), unread: true },
    { ...base, id: "other", title: "Other work", createdAt: ago(0.2), lastActivityAt: ago(0.1) },
  ];
  mountSidebar();
  await waitFor(() => expect(rowTitles(group("First project"))).toEqual(["Other work"]));
  const pinned = screen.getByRole("button", { name: "Pinned" }).closest(".sidebar-section") as HTMLElement;
  // The parent stays folded until the person opens it.
  expect(rowTitles(pinned)).toEqual(["Billing page tidy up"]);
  fireEvent.click(within(pinned).getByRole("button", { name: "Expand Billing page tidy up" }));
  expect(rowTitles(pinned)).toEqual(["Billing page tidy up", "billing-page-tidy-up · 7"]);
  const node = (title: string) => within(pinned).getByText(title).closest(".sidebar-tree-node")!;
  expect(node("Billing page tidy up").contains(node("billing-page-tidy-up · 7"))).toBe(true);
});

it("reads the family of a waiting sub thread whose parent no read holds, and draws it under that parent", async () => {
  fixture.trees = true;
  fixture.projects = [
    { id: "one", name: "First project", rootPath: "/projects/one" },
    { id: "busy", name: "Busy project", rootPath: "/projects/busy" },
  ];
  const base = { agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null } as const;
  fixture.threads = [
    { ...base, id: "far", title: "Far parent", projectId: "one", createdAt: ago(5), lastActivityAt: ago(4) },
    { ...base, id: "asks", title: "Asks from below", projectId: "one", parentThreadId: "far", parentRelation: "started", createdAt: ago(4), lastActivityAt: ago(3), activity: "waiting" },
    ...Array.from({ length: 30 }, (_, index) => ({ ...base, id: `busy-${index}`, title: `Busy ${index}`, projectId: "busy", createdAt: ago(2) - index, lastActivityAt: ago(2) - index })),
  ];
  mountSidebar();
  await waitFor(() => expect(rowTitles(group("First project"))).toEqual(["Far parent", "Asks from below"]));
  const node = (title: string) => within(group("First project")).getByText(title).closest(".sidebar-tree-node")!;
  expect(node("Far parent").contains(node("Asks from below"))).toBe(true);
  expect(core.call).toHaveBeenCalledWith("threads.list", expect.objectContaining({ selectedId: "asks", limit: 1 }));
});

it("lays a held project's rows out again at once when its order changes", async () => {
  dayThreads();
  const [recent, yesterday] = fixture.threads;
  fixture.threads = [
    { ...recent!, id: "old-busy", title: "Started long ago", createdAt: ago(5), lastActivityAt: Date.now() - 1000 },
    { ...yesterday!, id: "new-quiet", title: "Started today", createdAt: Date.now() - 60_000, lastActivityAt: Date.now() - 60_000 },
  ];
  mountSidebar();
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["old-busy", "new-quiet"]));
  fireEvent.pointerEnter(screen.getByRole("region", { name: "Workspaces" }));
  fixture.projects[0]!.settings = { threadOrder: "created" };
  act(() => useLayout.setState({ collapsed: [] }));
  await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["new-quiet", "old-busy"]));
});

it("reads the older threads of a project that keeps them in its rows from its own read, a press of Show N more at a time", async () => {
  dayThreads();
  fixture.projects[0]!.settings = { autoResolve: false };
  const base = fixture.threads[3]!;
  fixture.threads = Array.from({ length: 30 }, (_, index) => ({ ...base, id: `old-${index}`, title: `Old ${index}`, lastActivityAt: ago(30) - index * 1000 }));
  mountSidebar();
  const more = (count: number) => within(group("First project")).findByRole("button", { name: `Show ${count} more` });
  // Its own read goes on by itself until one press has rows to open.
  fireEvent.click(await more(20));
  expect(rowTitles(group("First project"))).toHaveLength(14);
  fireEvent.click(await more(10));
  fireEvent.click(await more(6));
  await waitFor(() => expect(rowTitles(group("First project"))).toHaveLength(30));
  expect(within(group("First project")).queryByRole("button", { name: /^Show \d+ more$/ })).toBeNull();
  expect(core.call).toHaveBeenCalledWith("threads.list", expect.objectContaining({ projectIds: ["one"], orderBy: "activity", limit: 37 }));
});

it("sets how a project lists its threads from its menu, saving each choice at once", async () => {
  projectThreads();
  mountSidebar();
  await screen.findByRole("button", { name: /Other notes/ });
  const saves = () =>
    vi
      .mocked(core.call)
      .mock.calls.filter(([method]) => method === "projects.updateSettings")
      .map(([, params]) => params);
  fireEvent.click(screen.getByRole("button", { name: "More for Second project" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Threads" }));
  const item = (role: "menuitemradio" | "menuitemcheckbox", name: string) => screen.getByRole(role, { name });
  await screen.findByRole("menuitemradio", { name: "Sort by latest activity" });
  expect(["Sort by latest activity", "Sort by date created"].map((name) => item("menuitemradio", name).getAttribute("aria-checked"))).toEqual(["true", "false"]);
  expect(["Resolve quiet threads", "Keep resolved threads resolved"].map((name) => item("menuitemcheckbox", name).getAttribute("aria-checked"))).toEqual(["true", "false"]);
  // Each choice sends only what changed, and the menu stays open on it.
  const choose = async (role: "menuitemradio" | "menuitemcheckbox", name: string, settings: Partial<ProjectSettings>) => {
    await waitFor(() => expect(item(role, name).getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(item(role, name));
    await waitFor(() => expect(saves().at(-1)).toEqual({ id: "two", settings }));
  };
  await choose("menuitemradio", "Sort by date created", { threadOrder: "created" });
  await choose("menuitemcheckbox", "Resolve quiet threads", { autoResolve: false });
  await choose("menuitemcheckbox", "Keep resolved threads resolved", { keepResolved: true });
  expect(saves()).toHaveLength(3);
  // The list reads the project again, and the open menu ticks what was saved.
  act(() => useLayout.setState({ collapsed: [] }));
  expect(["Sort by latest activity", "Sort by date created"].map((name) => item("menuitemradio", name).getAttribute("aria-checked"))).toEqual(["false", "true"]);
  expect(["Resolve quiet threads", "Keep resolved threads resolved"].map((name) => item("menuitemcheckbox", name).getAttribute("aria-checked"))).toEqual(["false", "true"]);
});

it("keeps a refused thread choice's words when the refusal comes after the menu closed, and puts the choice back", async () => {
  projectThreads();
  const call = vi.mocked(core.call);
  const answer = call.getMockImplementation()!;
  let refuse = (_error: Error) => {};
  call.mockImplementation((method, params) => (method === "projects.updateSettings" ? new Promise((_resolve, reject) => (refuse = reject)) : answer(method, params)));
  try {
    mountSidebar();
    await screen.findByRole("button", { name: /Other notes/ });
    const threads = async () => {
      fireEvent.click(screen.getByRole("button", { name: "More for Second project" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Threads" }));
      return screen.findByRole("menuitemcheckbox", { name: "Resolve quiet threads" });
    };
    fireEvent.click(await threads());
    await waitFor(() => expect(call).toHaveBeenCalledWith("projects.updateSettings", { id: "two", settings: { autoResolve: false } }));
    // Escape closes the submenu, then the menu, before the host answers.
    fireEvent.keyDown(screen.getByRole("menuitemcheckbox", { name: "Resolve quiet threads" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitemcheckbox")).toBeNull());
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Threads" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Threads" })).toBeNull());
    await act(async () => refuse(new Error("Project not found.")));
    expect((await threads()).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Project not found.");
  } finally {
    call.mockImplementation(answer);
  }
});

it("offers how No project lists its threads, from its right click and its More button, and nothing of the kind for a project only the cloud has", async () => {
  projectThreads();
  fixture.projects.push({ id: "cloud", name: "Cloud project", rootPath: "" });
  fixture.threads.push(
    { ...fixture.threads[0]!, id: "loose", title: "Loose notes", projectId: WORKSPACE_ID, pinnedAt: null },
    { ...fixture.threads[0]!, id: "far", title: "Far notes", projectId: "cloud", pinnedAt: null },
  );
  fixture.environment = true;
  const shown = async () => {
    const view = mountSidebar();
    await screen.findByRole("button", { name: /Loose notes/ });
    return view;
  };
  let view = await shown();
  fireEvent.contextMenu(label("No project"));
  expect((await screen.findAllByRole("menuitem")).map((each) => each.textContent?.trim())).toEqual(["New thread", "Environment…", "Threads", "Resolve all threads…"]);
  view.unmount();
  view = await shown();
  fireEvent.click(screen.getByRole("button", { name: "More for No project" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Threads" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Resolve quiet threads" }));
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("projects.updateSettings", { id: WORKSPACE_ID, settings: { autoResolve: false } }));
  view.unmount();
  await shown();
  fireEvent.contextMenu(label("Cloud project"));
  expect((await screen.findAllByRole("menuitem")).map((each) => each.textContent?.trim())).toEqual(["New thread", "Environment…"]);
});

it("asks to resolve all of a project's threads from its menu, and No project's, but not those of a project only the cloud has", async () => {
  projectThreads();
  fixture.projects.push({ id: "cloud", name: "Cloud project", rootPath: "" });
  fixture.threads.push(
    { ...fixture.threads[0]!, id: "loose", title: "Loose notes", projectId: WORKSPACE_ID, pinnedAt: null },
    { ...fixture.threads[0]!, id: "far", title: "Far notes", projectId: "cloud", pinnedAt: null },
  );
  fixture.environment = true;
  mountSidebar();
  await screen.findByRole("button", { name: /Loose notes/ });
  fireEvent.click(screen.getByRole("button", { name: "More for Second project" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Resolve all threads…" }));
  expect(useUi.getState().resolveAll).toEqual({ projectId: "two", name: "Second project" });
  // The menu closes; the confirm is the app's, so it stays.
  await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Resolve all threads…" })).toBeNull());
  act(() => useUi.getState().setResolveAll(null));
  fireEvent.contextMenu(label("No project"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Resolve all threads…" }));
  expect(useUi.getState().resolveAll).toEqual({ projectId: WORKSPACE_ID, name: "No project" });
  act(() => useUi.getState().setResolveAll(null));
  await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Resolve all threads…" })).toBeNull());
  fireEvent.contextMenu(label("Cloud project"));
  await screen.findByRole("menuitem", { name: "Environment…" });
  expect(screen.queryByRole("menuitem", { name: "Resolve all threads…" })).toBeNull();
});

it("keeps a folded No project that resolves nothing by age while it holds only old threads, reading on only once it is open", async () => {
  fixture.projects = [{ id: "one", name: "First project", rootPath: "/projects/one" }];
  fixture.workspace = { autoResolve: false };
  const base = { agent: "codex", activity: "idle", unread: false, session: { status: "idle", message: null }, pinnedAt: null, snoozedUntil: null } as const;
  // The list's pages fill with the first project's threads and stop where its Resolved starts, short of the Workspace's.
  fixture.threads = [
    ...Array.from({ length: 16 }, (_, index) => ({
      ...base,
      id: `one-${index}`,
      title: `One ${index}`,
      projectId: "one",
      lastActivityAt: index < 2 ? Date.now() - (index + 1) * 1000 : ago(3) - index * 1000,
    })),
    ...Array.from({ length: 14 }, (_, index) => ({ ...base, id: `loose-${index}`, title: `Loose ${index}`, projectId: WORKSPACE_ID, lastActivityAt: ago(30) - index * 1000 })),
  ];
  useLayout.setState({ collapsed: [`project:${WORKSPACE_ID}`] });
  mountSidebar();
  expect(await screen.findByRole("region", { name: "No project" })).toBeTruthy();
  expect(rowTitles(group("No project"))).toEqual([]);
  const limits = () =>
    vi
      .mocked(core.call)
      .mock.calls.filter(([method, params]) => method === "threads.list" && (params as RpcParams<"threads.list">).projectIds?.join() === WORKSPACE_ID)
      .map(([, params]) => (params as RpcParams<"threads.list">).limit);
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(new Set(limits())).toEqual(new Set([13]));
  fireEvent.click(label("No project"));
  expect(await within(group("No project")).findByRole("button", { name: "Show 10 more" })).toBeTruthy();
  expect(limits()).toContain(25);
});

it("offers Retry when the own read of a project that keeps its quiet threads fails", async () => {
  dayThreads();
  fixture.projects[0]!.settings = { autoResolve: false };
  const call = vi.mocked(core.call);
  const answer = call.getMockImplementation()!;
  let down = true;
  call.mockImplementation(async (method, params) => {
    const list = params as RpcParams<"threads.list">;
    if (down && method === "threads.list" && list.filter === "active" && list.projectIds?.join() === "one") throw new Error("The core stopped.");
    return answer(method, params);
  });
  try {
    mountSidebar();
    const retry = await screen.findByRole("button", { name: "Couldn’t load threads. Retry" });
    down = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Couldn’t load threads. Retry" })).toBeNull());
    await waitFor(() => expect(useUi.getState().threadOrder).toEqual(["recent", "yesterday", "week", "older"]));
  } finally {
    call.mockImplementation(answer);
  }
});
