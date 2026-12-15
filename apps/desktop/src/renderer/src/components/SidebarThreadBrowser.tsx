import { useSpaceThread, useSpaceProjects } from "../lib/space-queries";
import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isSubagentThread, WORKSPACE_ID, type ProjectThreadOrder, type ProjectThreadPrefs, type ThreadSummary } from "@openorc/protocol";
import { ALL_WORKSPACES, sidebarSubagents, useLayout } from "../lib/layout";
import {
  type GroupProject,
  type ListLayout,
  type NeedsYouFamilies,
  type ProjectDaySection,
  type ProjectPage,
  type SidebarDayList,
  type SidebarFilter,
  type ThreadPage,
  cachedListPage,
  callsThePerson,
  familiesToRead,
  inListOrder,
  listLayout,
  moreRows,
  NEEDS_YOU_PAGE,
  pinOrder,
  projectDaySections,
  projectRows,
  quietRoot,
  rootStatuses,
  subthreadStatuses,
  projectGroups,
  cloudProjects,
  inShownWorkspaces,
  sidebarDayList,
  projectActivity,
  projectPageGrows,
  quietBeforeFor,
  sidebarFoldKey,
  sidebarGroupsGrow,
  SIDEBAR_LIST,
  sidebarSectionOpen,
  sidebarThreadPage,
  THREAD_PAGE,
  threadTreeRows,
  threadFoldIds,
  threadResolved,
  useChildThreadPages,
  useSidebarNow,
} from "@openorc/client";
import { useOrclingChatIds } from "../lib/orclings";
import { useSpaceRpc as useRpc, useSpaceRpcs as useRpcs } from "../lib/space-queries";
import { useRouter } from "../lib/router";
import { useUi } from "../lib/ui";
import { ChevronRight, Search } from "./icons";
import { OrganizationAddProject } from "./OrganizationAddProject";
import { PROJECT_RESOLVED, ProjectResolved, useResolveThread, useThreadDrop } from "./SidebarResolved";
import { ListEdgeLines, useListEdges, type EdgeCall } from "./SidebarListEdge";
import { SidebarListHead } from "./SidebarListHead";
import { SidebarProjectGroup } from "./SidebarProjectGroup";
import { SidebarThreadFilter } from "./SidebarThreadFilter";
import type { RowProject } from "./ThreadLibraryRow";
import { ThreadTreeList } from "./ThreadTreeList";
import { IconButton, Tooltip } from "./ui";
import { useListHold } from "../lib/use-list-hold";
import { useThreadPrefsLookup } from "../lib/thread-prefs";
import { useScrollEdges } from "../lib/use-scroll-edges";
import { cn } from "../lib/cn";
import { useSpaceNavigation } from "../lib/space-navigation";
import { useOrganization } from "../lib/organization-context";

/** Every project, and every project's id with the Workspace's, which the list reads all of. */
export function useSidebarProjects() {
  const projects = useSpaceProjects();
  const personal = useSpaceNavigation((state) => !state.current || state.current === state.personal);
  useEffect(() => {
    if (!projects.data) return;
    const { workspace: chosen, setWorkspace } = useLayout.getState();
    // A removed project can't stay the app's scope; it goes back to All projects.
    if (chosen !== ALL_WORKSPACES && !projects.data.some((p) => p.id === chosen)) setWorkspace(ALL_WORKSPACES);
  }, [projects.data]);
  const all = [...(personal ? [WORKSPACE_ID] : []), ...(projects.data ?? []).map((project) => project.id)].sort();
  return { query: projects, all };
}

/** Loading an off-page selection must not replace the list's stable page query. */
type ChildPages = ReturnType<typeof useChildThreadPages>;

function useSelectedFamily(selected: ThreadSummary | null | undefined, filter: SidebarFilter, pages: readonly (readonly ThreadSummary[] | undefined)[], children: ChildPages) {
  const offPage = Boolean(selected && !pages.some((page) => page?.some((thread) => thread.id === selected.id)));
  const family = useRpc(
    "threads.list",
    {
      projectId: selected?.projectId,
      filter,
      includeChildren: true,
      limit: 1,
      selectedId: selected?.id,
      ...children.params(selected?.projectId),
    },
    { enabled: offPage },
  ).data;
  // Once the pages hold the selection this read stops refreshing but keeps its last answer, which would cover their newer rows.
  return offPage ? family : undefined;
}

function withFamily(page: ThreadSummary[] | undefined, family: ThreadSummary[] | undefined, projectIds: readonly string[]): ThreadSummary[] | undefined {
  if (!page) return page;
  return [...new Map([...page, ...(family ?? []).filter((thread) => projectIds.includes(thread.projectId))].map((thread) => [thread.id, thread])).values()];
}

/** The list keeps its filters and loaded pages across app destinations, and while it is folded. */
export function SidebarThreadBrowser({ name }: { name: ReactNode }) {
  const children = useChildThreadPages();
  const saved = useLayout((s) => s.collapsed);
  const ids = threadFoldIds(saved);
  const reads = useRpcs(
    "threads.get",
    ids.map((id) => ({ id })),
  );
  const missingKey = JSON.stringify(ids.filter((_, index) => reads[index]?.data === null));
  useEffect(() => {
    useLayout.getState().pruneThreadFolds(new Set(JSON.parse(missingKey) as string[]));
  }, [missingKey]);
  return <ThreadGroups children={children} name={name} />;
}

/**
 * One list across every project, newest work first, read a page at a time. Pinned threads come from their own read so
 * an old pin still leads the list, and so do the threads that need you, so a project's count holds them all.
 */
function useThreadList(children: ChildPages) {
  const spaceId = useSpaceNavigation((state) => state.current);
  const ownership = useSpaceNavigation((state) => state.ownership);
  const queryClient = useQueryClient();
  const pinnedOnly = useLayout((s) => s.pinnedOnly);
  const hidden = useLayout((s) => s.hiddenWorkspaces);
  const [limit, setLimit] = useState(THREAD_PAGE);
  const { query: projects, all: projectIds } = useSidebarProjects();
  const homes = useOrclingChatIds();
  const activeId = useRouter((s) => (s.route.view === "thread" ? s.route.threadId : null));
  const active = useSpaceThread(activeId ?? "", { enabled: Boolean(activeId) });
  const listed = { projectIds, filter: "active" as const, orderBy: "activity" as const, includeChildren: true, ...children.params(), ...(spaceId ? { spaceId, ownership } : {}) };
  const params = [{ ...listed, pinnedOnly, limit: limit + 1 }];
  const queries = useRpcs("threads.list", params, { enabled: Boolean(projects.data), refetchInterval: 60_000 });
  const besides = { enabled: Boolean(projects.data) && !pinnedOnly, refetchInterval: 60_000 };
  const pins = useRpc("threads.list", { ...listed, pinnedOnly: true }, besides);
  const needsYou = useRpc("threads.list", { ...listed, needsYou: true, limit: NEEDS_YOU_PAGE }, besides);
  const fetched = queries.map((query, index) => (query.data ? { rows: query.data, limit } : cachedListPage(queryClient, params[index]!)));
  const family = useSelectedFamily(
    active.data,
    active.data?.archivedAt ? "archived" : "active",
    fetched.map((page) => page?.rows),
    children,
  );
  const selected = active.data && projectIds.includes(active.data.projectId) && !hidden.includes(active.data.projectId) && (!pinnedOnly || active.data.pinnedAt) ? active.data : null;
  const inShown = (rows: ThreadSummary[] | undefined) => rows && inShownWorkspaces(rows, hidden);
  /**
   * A read as the list shows it. `within` makes it one project's own, which holds the open thread only when it is that
   * project's; `order` is the order that read asked for.
   */
  const page = (rows: ThreadSummary[] | undefined, filter: SidebarFilter, shown: number, within?: string, order?: ProjectThreadOrder) => {
    const held = !within || selected?.projectId === within ? selected : null;
    const own = inShown(withFamily(rows, family, within ? [within] : projectIds));
    return sidebarThreadPage({ projectId: held?.projectId ?? WORKSPACE_ID, fetched: own, selected: held, filter, limit: shown, now: Date.now(), hidden: homes, order });
  };
  const apart = (rows: ThreadSummary[] | undefined) =>
    sidebarThreadPage({ projectId: WORKSPACE_ID, fetched: inShown(rows), selected: null, filter: "active", limit: Number.MAX_SAFE_INTEGER, now: Date.now(), hidden: homes });
  const pages = fetched.map((fetchedPage) => page(fetchedPage?.rows, "active", fetchedPage?.limit ?? limit));
  return {
    projects,
    /** Every row read, hidden workspaces' too, so a cloud project the person hid still has its place in the filter. */
    seen: [...fetched.map((each) => each?.rows), pins.data, needsYou.data].flatMap((rows) => rows ?? []),
    queries,
    listed,
    page,
    pages,
    /** A read as the list shows it beside its pages, which holds no open thread of its own. */
    readApart: apart,
    pinPage: apart(pins.data),
    needsYouPage: apart(needsYou.data),
    /** The open thread's own page when it was put in Resolved, so its project holds it while its Resolved is folded. */
    resolvedPage: selected?.archivedAt ? page([], "archived", THREAD_PAGE) : undefined,
    activeId,
    pinnedOnly,
    pending: queries.some((query) => query.isPending),
    limit,
    loadMore: () => setLimit((old) => old + THREAD_PAGE),
  };
}

type ThreadList = ReturnType<typeof useThreadList>;

/** What the list says under its groups: why it lists nothing, or that a read failed, with Retry. `reads` are its projects' own. */
function ListFeedback({ state, reads, shown, snoozed }: { state: ThreadList; reads: ProjectPages["queries"]; shown: number; snoozed: number }) {
  const organization = useSpaceNavigation((state) => Boolean(state.current && state.current !== state.personal));
  const admin = useOrganization()?.organization?.role === "admin";
  const { projects, queries, pages, pinnedOnly, pending } = state;
  if (projects.isError) return null;
  const hasMore = pages.some((page) => page.hasMore);
  const failed = [...queries, ...reads].filter((query) => query.isError);
  if (failed.length)
    return (
      <button className="browser-empty" onClick={() => failed.forEach((query) => void query.refetch())}>
        Couldn’t load threads. Retry
      </button>
    );
  if (pending && !shown) return <p className="browser-empty">Loading threads…</p>;
  // Every project keeps its label, empty or not, so the list comes up empty only with no projects or under the pinned filter.
  if (shown || snoozed || hasMore) return null;
  if (pinnedOnly) return <p className="browser-empty">No pinned threads.</p>;
  return projects.data?.length === 0 ? <p className="browser-empty">{organization && !admin ? "No projects available" : "No projects yet."}</p> : null;
}

/**
 * The list's parts from its pages: pins, the rest, snoozed threads apart, and the resolved threads those pages hold. A
 * project that resolves nothing by its age keeps its quiet threads in its rows, with the older ones from its own read.
 * A sub thread that needs the person goes under its parent, from whichever read holds that parent or its `families`.
 */
function dayList(state: ThreadList, now: number, prefsOf: PrefsOf, projectPages: readonly ProjectPage[], families: NeedsYouFamilies) {
  const { pages, pinPage, needsYouPage, resolvedPage, pinnedOnly, activeId } = state;
  const autoResolves = (projectId: string) => prefsOf(projectId).autoResolve;
  return sidebarDayList({ pages, pins: pinPage, needsYou: needsYouPage, families, resolved: resolvedPage, pinnedOnly, activeId, now, autoResolves, projectPages });
}

/**
 * The family of each thread that needs the person whose parent none of the list's reads holds, read by that thread's
 * id, so it comes with its parent and the list draws it there. Until its read comes the thread waits rather than stand
 * alone for a moment; a read that failed leaves it a thread of its own.
 */
function useNeedsYouFamilies(state: ThreadList, projectPages: readonly ProjectPage[]): NeedsYouFamilies {
  const ids = familiesToRead(state.needsYouPage, [state.pinPage, ...state.pages, ...projectPages.map(({ page }) => page), state.resolvedPage]);
  const queries = useRpcs(
    "threads.list",
    ids.map((id) => ({ ...state.listed, limit: 1, selectedId: id })),
    { refetchInterval: 60_000 },
  );
  return new Map(
    ids.flatMap((id, index): [string, ThreadPage | null][] => {
      const query = queries[index];
      if (query?.data) return [[id, state.readApart(query.data)]];
      return query?.isError ? [[id, null]] : [];
    }),
  );
}

/** Each project's choices of how it lists its threads, by its id. */
type PrefsOf = (projectId: string) => ProjectThreadPrefs;

/**
 * The groups' projects in the order projects come, then those only OpenOrc Cloud has, then No project, for the
 * Workspace's threads, which belong to none. Each one on this Mac carries its choices of how it lists its threads; one
 * only OpenOrc Cloud has keeps none, so it lists them as before those choices existed.
 */
function groupProjects(projects: readonly { id: string; name: string; rootPath: string }[] | undefined, rows: readonly ThreadSummary[], prefsOf: PrefsOf): GroupProject[] {
  const known = new Set(projects?.map((project) => project.id));
  return [
    ...(projects ?? []).map(({ id, name, rootPath }): GroupProject => (rootPath ? { id, name, rootPath, prefs: prefsOf(id) } : { id, name, rootPath, cloud: true })),
    ...cloudProjects(rows).filter((project) => !known.has(project.id)),
    { id: WORKSPACE_ID, name: "No project", prefs: prefsOf(WORKSPACE_ID) },
  ];
}

/**
 * Each project's group as the list shows it: open or folded by the reader, the most recently active on top. Every
 * project has one, an empty one too, but the Workspace only while it holds threads, resolved ones too (`workspaceResolved`),
 * or is hidden. While the list is `held`, rows that would arrive, leave or move wait; what the person reaches for lands at once.
 */
function useGroupPages(
  list: SidebarDayList,
  projects: readonly GroupProject[],
  collapsed: readonly string[],
  { ready, held, now, workspaceResolved }: { ready: boolean; held: boolean; now: number; workspaceResolved: boolean },
) {
  const [more, setMore] = useState<readonly string[]>([]);
  const remembered = useRef<ListLayout | null>(null);
  const hidden = useLayout((s) => s.hiddenWorkspaces);
  const known = ready ? JSON.stringify(projects.map((project) => project.id)) : null;
  useEffect(() => {
    if (known) useLayout.getState().pruneHiddenWorkspaces(JSON.parse(known) as string[]);
  }, [known]);
  const holding = new Set(list.shown(list.rest, false).map((root) => root.id));
  const holdsActive = (root: ThreadSummary) => holding.has(root.id);
  const groups = projectGroups(projects, list.rest, list.all).filter((group) => group.project.id !== WORKSPACE_ID || group.roots.length || workspaceResolved || hidden.includes(WORKSPACE_ID));
  const layout = listLayout(ready ? remembered.current : null, { groups, quiet: quietRoot(list.all), now, held, own: [...more, ...holding] });
  useEffect(() => {
    if (ready) remembered.current = layout;
  });
  return inListOrder(groups, layout).map((group) => {
    const id = group.project.id;
    const open = sidebarSectionOpen(collapsed, "project", id);
    const rows = layout.rows.get(id) ?? [];
    return { ...group, open, ...projectRows(group.roots, { rows, open, holdsActive }), showMore: () => setMore((old) => [...old, ...moreRows(group.roots, rows)]) };
  });
}

type GroupPage = ReturnType<typeof useGroupPages>[number];

/** The groups the list draws: none under the pinned filter, and none of a workspace the person hid. */
function drawnGroups(groups: GroupPage[], { pinnedOnly, hidden }: { pinnedOnly: boolean; hidden: readonly string[] }) {
  const shown = groups.filter((group) => !hidden.includes(group.project.id));
  return { groups: pinnedOnly ? [] : shown, everyHidden: groups.length > 0 && !shown.length };
}

/** What calls the person in the groups, each by its row, or by its project's label while the project is folded. */
function edgeCalls(groups: readonly GroupPage[], all: readonly ThreadSummary[]): EdgeCall[] {
  const below = subthreadStatuses(all);
  return groups.flatMap((group) => {
    const statuses = rootStatuses(group.roots, all);
    const calls = (group.open ? group.rows : group.roots).filter((root) => callsThePerson(statuses.get(root.id)));
    const anchor = (root: ThreadSummary) => (group.open ? `[data-row=${JSON.stringify(root.id)}]` : `[data-project-label=${JSON.stringify(group.project.id)}]`);
    return calls.map((root) => ({ thread: root, subthreads: below.get(root.id) ?? null, anchor: anchor(root) }));
  });
}

/** Roots the list shows together, with the threads their trees are made of. */
type ListPart = { roots: ThreadSummary[]; all: ThreadSummary[] };

/**
 * What the list keeps up behind it: the keyboard's order through the rows it shows, part after part, and reading on by
 * itself until every group is whole.
 */
function useListUpkeep({ activeId, pinnedOnly, pending, limit, loadMore }: ThreadList, list: SidebarDayList, shown: readonly ListPart[], children: ChildPages) {
  const collapsed = useLayout((s) => s.collapsed);
  const subagents = useLayout(sidebarSubagents);
  const orderKey = JSON.stringify(shown.flatMap(({ roots, all }) => threadTreeRows(roots, all, collapsed, activeId ? [activeId] : [], children.limits, subagents)).map((row) => row.thread.id));
  useEffect(() => {
    useUi.getState().setThreadOrder(JSON.parse(orderKey) as string[]);
  }, [orderKey]);
  const grows = !pinnedOnly && !pending && sidebarGroupsGrow({ end: list.end, hasMore: list.hasMore, limit });
  useEffect(() => {
    if (grows) loadMore();
  }, [grows, limit, loadMore]);
}

/** A project's Resolved as its group shows it: folded, only the open thread's tree; open, its own reads. */
type ResolvedPart = ListPart & { open: boolean; hasMore: boolean; pending: boolean };

/**
 * The projects whose Resolved the list reads: each open one in an open group, and the Workspace's while it lists no
 * thread, since its group shows only while it holds some.
 */
function resolvedReads(projects: readonly GroupProject[], list: SidebarDayList, collapsed: readonly string[], { pinnedOnly, hidden }: { pinnedOnly: boolean; hidden: readonly string[] }) {
  if (pinnedOnly) return [];
  const open = (id: string) => sidebarSectionOpen(collapsed, "project", id) && sidebarSectionOpen(collapsed, "resolved", id);
  const empty = (id: string) => id === WORKSPACE_ID && !list.rest.some((root) => root.projectId === id);
  return projects.map((project) => project.id).filter((id) => !hidden.includes(id) && (open(id) || empty(id)));
}

/** The page size of each project's own reads, and a way to read the next page of some of them. */
function usePageLimits() {
  const [limits, setLimits] = useState<Readonly<Record<string, number>>>({});
  const more = useCallback((ids: readonly string[]) => setLimits((old) => ({ ...old, ...Object.fromEntries(ids.map((id) => [id, (old[id] ?? THREAD_PAGE) + THREAD_PAGE])) })), []);
  return { limits, limitOf: (id: string) => limits[id] ?? THREAD_PAGE, more };
}

/**
 * Each project's Resolved. One that is read is read for its project alone: the threads put there and, from the
 * project's own list, those quiet since before yesterday. That list reads on by itself until it reaches them; past
 * that the reader asks. A project that resolves nothing by its age has no quiet threads to find there, so it reads
 * only what was put there. A folded one keeps the open thread's tree from the list's own pages.
 */
function useProjectResolved(state: ThreadList, list: SidebarDayList, reading: readonly string[], now: number, prefsOf: PrefsOf) {
  const queryClient = useQueryClient();
  const { limits, limitOf, more } = usePageLimits();
  const autoResolves = (id: string) => prefsOf(id).autoResolve;
  const quietIn = reading.filter(autoResolves);
  const reads = (filter: SidebarFilter, ids: readonly string[]) => ids.map((id) => ({ ...state.listed, projectIds: [id], filter, limit: limitOf(id) + 1 }));
  const [listParams, putParams] = [reads("active", quietIn), reads("archived", reading)];
  const lists = useRpcs("threads.list", listParams, { refetchInterval: 60_000 });
  const puts = useRpcs("threads.list", putParams, { refetchInterval: 60_000 });
  // While a longer page loads, each read keeps the last page it read, as the list's own does.
  const page = (id: string, [queries, params, index]: [typeof lists, typeof listParams, number], filter: SidebarFilter) => {
    const rows = queries[index]?.data;
    const kept = rows ? { rows, limit: limitOf(id) } : cachedListPage(queryClient, params[index]!);
    return state.page(kept?.rows, filter, kept?.limit ?? limitOf(id), id);
  };
  const parts = new Map(
    reading.map((id, index) => {
      const at = quietIn.indexOf(id);
      const pages = at < 0 ? [] : [page(id, [lists, listParams, at], "active")];
      const days = sidebarDayList({ pages, resolved: page(id, [puts, putParams, index], "archived"), pinnedOnly: false, activeId: state.activeId, now, autoResolves });
      const pending = Boolean(lists[at]?.isPending || puts[index]?.isPending);
      const part: ResolvedPart = { open: true, roots: days.resolved.roots, all: days.all, hasMore: days.resolved.hasMore, pending };
      return [id, { part, grows: !pending && sidebarGroupsGrow({ end: days.end, hasMore: days.hasMore, limit: limitOf(id) }) }];
    }),
  );
  const growing = JSON.stringify(reading.filter((id) => parts.get(id)?.grows));
  useEffect(() => {
    const ids = JSON.parse(growing) as string[];
    if (ids.length) more(ids);
  }, [growing, limits, more]);
  const held = list.shown(list.resolved.roots, false);
  return {
    of: (projectId: string, open: boolean): ResolvedPart =>
      (open ? parts.get(projectId)?.part : undefined) ?? { open, roots: held.filter((root) => root.projectId === projectId), all: list.all, hasMore: false, pending: false },
    /** Whether a project that is read holds any resolved thread. */
    holds: (projectId: string) => Boolean(parts.get(projectId)?.part.roots.length),
    showMore: (projectId: string) => more([projectId]),
  };
}

/**
 * The projects whose Resolved would list nothing, by the core's own count of each. One not counted yet, or by a core
 * that does not count, is not taken for empty. A project that resolves nothing by its age counts what was put there.
 */
function useEmptyResolved(projects: readonly GroupProject[], now: number): ReadonlySet<string> {
  const counts = useRpcs(
    "threads.resolvedCount",
    projects.map((project) => ({ projectIds: [project.id], quietBefore: quietBeforeFor(project.prefs, now) })),
    { refetchInterval: 60_000 },
  );
  return new Set(projects.filter((_, index) => counts[index]?.data === 0).map((project) => project.id));
}

/**
 * A project's own read of its active threads, with the page size it asked for. `settling` while that page is on its
 * way; `blank` while nothing of the project's read has come yet, not even a shorter page.
 */
type ApartRead = { id: string; limit: number; settling: boolean; blank: boolean; read: ProjectPage };

/**
 * The own reads of the projects whose quiet threads stay in their rows, each open one the list reads and shows, in the
 * project's own order. The list's pages stop where Resolved starts, so such a project's older threads come from here.
 * The Workspace's is read folded too, since its group shows only while it holds threads.
 */
function useProjectPages(state: ThreadList, projects: readonly GroupProject[], collapsed: readonly string[], hidden: readonly string[]) {
  const queryClient = useQueryClient();
  const { limitOf, more } = usePageLimits();
  const shown = (id: string) => state.listed.projectIds.includes(id) && !hidden.includes(id) && (id === WORKSPACE_ID || sidebarSectionOpen(collapsed, "project", id));
  const apart = state.pinnedOnly ? [] : projects.filter((project) => project.prefs?.autoResolve === false && shown(project.id));
  const params = apart.map((project) => ({ ...state.listed, projectIds: [project.id], orderBy: project.prefs?.threadOrder ?? "activity", limit: limitOf(project.id) + 1 }));
  const queries = useRpcs("threads.list", params, { refetchInterval: 60_000 });
  const reads = apart.map(({ id }, index): ApartRead => {
    const asked = params[index]!;
    const rows = queries[index]?.data;
    // While a longer page loads, the read keeps the last page it read, as the list's own does.
    const kept = rows ? { rows, limit: limitOf(id) } : cachedListPage(queryClient, asked);
    const page = state.page(kept?.rows, "active", kept?.limit ?? limitOf(id), id, asked.orderBy);
    const settling = Boolean(queries[index]?.isPending);
    return { id, limit: limitOf(id), settling, blank: settling && !kept, read: { projectIds: [id], order: asked.orderBy, page } };
  });
  return { queries, reads, pages: reads.map(({ read }) => read), pending: reads.some(({ blank }) => blank), more };
}

type ProjectPages = ReturnType<typeof useProjectPages>;

/**
 * A project read apart reads its next page by itself while its group is open and holds less than one press of "Show N
 * more" past the rows it shows, so that press always has rows to open. A folded group shows no rows to press past.
 */
function useProjectPagesGrow({ reads, more }: ProjectPages, groups: readonly GroupPage[]) {
  const hiddenIn = new Map(groups.filter((group) => group.open).map((group) => [group.project.id, group.hidden]));
  const grows = ({ id, limit, settling, read }: ApartRead) => !settling && hiddenIn.has(id) && projectPageGrows({ hasMore: read.page.hasMore, hidden: hiddenIn.get(id) ?? 0, limit });
  const growing = JSON.stringify(reads.filter(grows).map(({ id, limit }) => [id, limit]));
  useEffect(() => {
    const ids = (JSON.parse(growing) as [string, number][]).map(([id]) => id);
    if (ids.length) more(ids);
  }, [growing, more]);
}

/**
 * The threads grouped by project, in the order projects come and, inside each, in the project's own order (the most
 * recently active first unless it lists them by when they started), held still while the pointer or the keyboard is in
 * the list. Pinned threads lead in a group of their own that never scrolls away, each project ends with its own
 * Resolved, and snoozed threads follow the projects. A line at an edge names what calls the person past it. Its head is
 * `name`, the sidebar's switcher, then Search, Add project and the filter.
 */
function ThreadGroups({ children, name }: { children: ChildPages; name: ReactNode }) {
  const state = useThreadList(children);
  const { projects, activeId, pinnedOnly, pending } = state;
  const collapsed = useLayout((s) => s.collapsed);
  const hidden = useLayout((s) => s.hiddenWorkspaces);
  const now = useSidebarNow();
  const prefsOf = useThreadPrefsLookup();
  const shownProjects = groupProjects(projects.data, state.seen, prefsOf);
  const apart = useProjectPages(state, shownProjects, collapsed, hidden);
  const list = dayList(state, now, prefsOf, apart.pages, useNeedsYouFamilies(state, apart.pages));
  const hold = useListHold();
  const ready = !pending && !apart.pending && !sidebarGroupsGrow({ end: list.end, hasMore: list.hasMore, limit: state.limit });
  const resolved = useProjectResolved(state, list, resolvedReads(shownProjects, list, collapsed, { pinnedOnly, hidden }), now, prefsOf);
  const emptyResolved = useEmptyResolved(shownProjects, now);
  // Under the pinned filter the groups are empty; their layout is not kept, so the list comes back as it was.
  const allGroups = useGroupPages(list, shownProjects, collapsed, { ready: ready && !pinnedOnly, held: hold.held, now, workspaceResolved: resolved.holds(WORKSPACE_ID) });
  useProjectPagesGrow(apart, allGroups);
  const { groups, everyHidden } = drawnGroups(allGroups, { pinnedOnly, hidden });
  const pinsOpen = sidebarSectionOpen(collapsed, "pinned", SIDEBAR_LIST);
  const pins = pinOrder(list.shown(list.pinned, pinsOpen));
  const snoozedOpen = sidebarSectionOpen(collapsed, "snoozed", SIDEBAR_LIST);
  const snoozed = list.shown(list.snoozed, snoozedOpen);
  const drawn = groups.map((group) => ({ group, part: resolved.of(group.project.id, group.open && sidebarSectionOpen(collapsed, "resolved", group.project.id)) }));
  const named = new Map<string, RowProject>(shownProjects.map((project) => [project.id, { name: project.name }]));
  const inList = (roots: ThreadSummary[]): ListPart => ({ roots, all: list.all });
  const shown = [inList(pins), ...drawn.flatMap(({ group, part }) => [inList(group.rows), part]), inList(snoozed)];
  useListUpkeep(state, list, shown, children);
  const rows = (roots: ThreadSummary[], mixed = false, all = list.all) => (
    <ThreadTreeList childLimits={children.limits} onShowMore={children.showMore} roots={roots} all={all} activeId={activeId} projects={mixed ? named : undefined} />
  );
  const toggle = (fold: string) => () => useLayout.getState().toggleCollapsed(fold);
  const resolvedIds = new Set(drawn.flatMap(({ part }) => part.roots.map((root) => root.id)));
  const takes = resolvable(list, resolvedIds, now, prefsOf);
  /** A project's Resolved under its rows. A folded project keeps only the open thread's tree, with no label. */
  const resolvedIn = ({ project, open: groupOpen }: GroupPage, part: ResolvedPart) => {
    const held = rows(part.roots, false, part.all);
    if (!groupOpen) return held;
    return (
      <ProjectResolved open={part.open} empty={emptyResolved.has(project.id) && !part.roots.length && !part.pending} onToggle={toggle(sidebarFoldKey.resolved(project.id))} accepts={takes(project.id)}>
        {held}
        {part.open ? <ResolvedFeedback part={part} onShowMore={() => resolved.showMore(project.id)} /> : null}
      </ProjectResolved>
    );
  };
  const pinned = list.pinned.length ? (
    <Section label="Pinned" count={list.pinned.length} open={pinsOpen} onToggle={toggle(sidebarFoldKey.pinned(SIDEBAR_LIST))}>
      {rows(pins, true)}
      <PinsMore state={state} list={list} open={pinsOpen} />
    </Section>
  ) : null;
  return (
    <section className="sidebar-workspaces" aria-label="Workspaces" {...hold.props}>
      <SidebarListHead name={name} tools={<ListTools empty={projects.data?.length === 0} workspaces={allGroups.map((group) => group.project)} />} />
      <div className="conversation-browser">
        {pinnedOnly ? null : <div className="sidebar-pinned">{pinned}</div>}
        <GroupsView calls={edgeCalls(groups, list.all)} resolved={resolvedIds}>
          <ProjectsFailed projects={projects} />
          {pinnedOnly ? pinned : null}
          {drawn.map(({ group, part }) => (
            <SidebarProjectGroup
              key={group.project.id}
              project={group.project}
              open={group.open}
              waiting={group.waiting}
              activity={projectActivity(group.roots, group.waiting)}
              hidden={group.hidden}
              onToggle={toggle(sidebarFoldKey.project(group.project.id))}
              onShowMore={group.showMore}
              resolved={resolvedIn(group, part)}
            >
              {group.open ? <ProjectDays sections={projectDaySections(group.rows, list.all, now, group.project.prefs?.threadOrder)} rows={rows} /> : rows(group.rows)}
            </SidebarProjectGroup>
          ))}
          {everyHidden ? null : <ListFeedback state={state} reads={apart.queries} shown={list.pinned.length + list.rest.length + list.resolved.roots.length} snoozed={list.snoozed.length} />}
          {list.snoozed.length ? (
            <Section label="Snoozed" count={list.snoozed.length} open={snoozedOpen} onToggle={toggle(sidebarFoldKey.snoozed(SIDEBAR_LIST))}>
              {rows(snoozed, true)}
            </Section>
          ) : null}
        </GroupsView>
      </div>
    </section>
  );
}

/**
 * An open project's rows by the days they last worked: today's lead with no label, each later day a faint label over
 * its rows and only while it holds some. A folded project keeps only the open thread's tree, with no label.
 */
function ProjectDays({ sections, rows }: { sections: ProjectDaySection[]; rows: (roots: ThreadSummary[]) => ReactNode }) {
  return sections.map(({ day, label, roots }) => (
    <Fragment key={day}>
      {label ? <p className="sidebar-day-label">{label}</p> : null}
      {rows(roots)}
    </Fragment>
  ));
}

/**
 * The part of the list that scrolls, under the lines at its edges. An open project's label sticks to its top while the
 * project's rows scroll under it, so the list's fade and its top line start under that label. A thread dragged out of
 * a project's Resolved onto the list's other rows goes back to the list.
 */
function GroupsView({ calls, resolved, children }: { calls: EdgeCall[]; resolved: ReadonlySet<string>; children: ReactNode }) {
  const resolve = useResolveThread();
  const reopen = useThreadDrop(
    (id, over) => resolved.has(id) && !over.closest(`.${PROJECT_RESOLVED}`),
    (id) => resolve(id, false),
  );
  const fades = useScrollEdges();
  const edges = useListEdges(calls, ".sidebar-project-head");
  const [fadesRef, edgesRef] = [fades.ref, edges.ref];
  const ref = useCallback(
    (element: HTMLDivElement | null) => {
      const unfade = fadesRef(element);
      const unedge = edgesRef(element);
      return () => {
        unfade?.();
        unedge?.();
      };
    },
    [fadesRef, edgesRef],
  );
  return (
    <div className="sidebar-list-view" style={{ "--head-cover": `${edges.cover}px` } as CSSProperties}>
      <div
        {...fades}
        ref={ref}
        className="browser-threads scroll-edges"
        data-edge-above={edges.edges.above.length ? true : undefined}
        data-edge-below={edges.edges.below.length ? true : undefined}
        data-drop={reopen.over || undefined}
        {...reopen.props}
      >
        {children}
      </div>
      <ListEdgeLines edges={edges.edges} calls={calls} onBring={edges.bring} />
    </div>
  );
}

/** Under the pinned filter, Pinned is the whole list and reads on a page at a time. */
function PinsMore({ state, list, open }: { state: ThreadList; list: SidebarDayList; open: boolean }) {
  return open && state.pinnedOnly && list.hasMore ? <LoadMore pending={state.pending} onClick={state.loadMore} /> : null;
}

function ProjectsFailed({ projects }: { projects: ThreadList["projects"] }) {
  if (!projects.isError) return null;
  return (
    <button className="browser-empty" onClick={() => void projects.refetch()}>
      Couldn’t load projects. Retry
    </button>
  );
}

/**
 * The list head's tools: Search, the app's one search, which opens the palette over the window, then Add project and the
 * filter. With no project yet, Add project alone.
 */
function ListTools({ empty, workspaces }: { empty: boolean; workspaces: readonly GroupProject[] }) {
  const add = <OrganizationAddProject />;
  if (empty) return add;
  return (
    <>
      <Tooltip label="Search">
        <IconButton size="xs" aria-label="Search" className="no-drag" onClick={() => useUi.getState().setPalette(true)}>
          <Search size={16} />
        </IconButton>
      </Tooltip>
      {add}
      <SidebarThreadFilter workspaces={workspaces} />
    </>
  );
}

/**
 * Which dragged threads a project's Resolved takes: a listed thread of its own, not a subagent's, not resolved already
 * by the project's own rule, so an old quiet thread kept in its rows can be put there.
 */
function resolvable(list: SidebarDayList, resolved: ReadonlySet<string>, now: number, prefsOf: PrefsOf) {
  const byId = new Map(list.all.map((thread) => [thread.id, thread]));
  return (projectId: string) => (id: string) => {
    const thread = byId.get(id);
    return thread?.projectId === projectId && !isSubagentThread(thread) && !threadResolved(thread, now, prefsOf(projectId)) && !resolved.has(id);
  };
}

/** An open Resolved's paging, or why it lists nothing. */
function ResolvedFeedback({ part, onShowMore }: { part: ResolvedPart; onShowMore: () => void }) {
  if (part.hasMore) return <LoadMore pending={part.pending} onClick={onShowMore} />;
  if (part.roots.length) return null;
  return <p className="browser-empty">{part.pending ? "Loading threads…" : "No resolved threads."}</p>;
}

function LoadMore({ pending, onClick }: { pending: boolean; onClick: () => void }) {
  return (
    <button className="browser-load-more" onClick={onClick} disabled={pending}>
      {pending ? "Loading threads…" : "Load more"}
    </button>
  );
}

/** A part of the list that folds under its heading. The count shows only where it is the whole of that part. */
function Section({ label, count, open, onToggle, children }: { label: string; count?: number; open: boolean; onToggle: () => void; children: ReactNode }) {
  const [animate, setAnimate] = useState(false);
  return (
    <div className="sidebar-section" data-open={open || undefined}>
      <button
        aria-expanded={open}
        onClick={() => {
          setAnimate(true);
          onToggle();
        }}
        className="sidebar-section-toggle no-drag"
      >
        <span>{label}</span>
        <ChevronRight size={12} className="sidebar-section-chevron" />
        {count !== undefined && !open ? <span className="sidebar-section-count tabular">{count}</span> : null}
      </button>
      <div className={cn("sidebar-thread-list", animate && open && "motion-stagger")}>{children}</div>
    </div>
  );
}
