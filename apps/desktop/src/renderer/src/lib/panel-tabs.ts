import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ChangeSelection, FileSelection, PanelTab } from "./layout";
import { movedBefore } from "./tab-order";

export type PanelPage =
  | { kind: "newtab" }
  | { kind: "browser"; url: string; title: string }
  | { kind: "file"; selection: FileSelection | null }
  | { kind: "changes"; selection: ChangeSelection | null }
  | DevicePage
  | CanvasPage
  /** `commit` is the one commit Commits shows in place of its list, by id; `pull` the one pull request Pull requests shows in place of its list, by number. */
  | { kind: "tool"; tool: Exclude<PanelTab, "newtab" | "browser" | "file" | "changes" | "device" | "canvas">; shell?: TerminalShell; commit?: string; pull?: number };

/** A simulator or emulator's screen. With no device it is the picker; `name` labels the tab before the list loads. */
export type DevicePage = { kind: "device"; deviceId: string | null; name: string };

/** One of the project's canvases, by id, named for its tab. With no canvas it is the project's list of them. */
export type CanvasPage = { kind: "canvas"; canvasId: string | null; name: string };

/** A Terminal tab's own shell. The conversation's first Terminal has none and keeps the conversation's shell. */
export type TerminalShell = { id: string; number: number };

export type WorkTab = { id: string; entries: [PanelPage, ...PanelPage[]]; index: number };

/** One part of the panel's stack: its own tabs, the one it shows, and its share of the panel's height. */
export type TabGroup = { id: string; tabs: [WorkTab, ...WorkTab[]]; activeId: string; size: number };

/** A conversation's panel: its groups from top to bottom, and the one last worked in, where pages asked for from elsewhere open. */
export type PanelSession = { groups: [TabGroup, ...TabGroup[]]; focusedId: string };

/** Where a tab carried out of its strip lands: in a group's strip, ahead of a tab or last, or in a new group above or below one. */
export type TabDrop = { group: string; beforeId: string | null } | { beside: string; side: "above" | "below" };

export const currentPage = (tab: WorkTab): PanelPage => tab.entries[tab.index] ?? tab.entries[0];
export const pageType = (page: PanelPage): PanelTab => (page.kind === "tool" ? page.tool : page.kind);
export const shownTab = (group: TabGroup): WorkTab => group.tabs.find((tab) => tab.id === group.activeId) ?? group.tabs[0];
export const focusedGroup = (session: PanelSession): TabGroup => session.groups.find((group) => group.id === session.focusedId) ?? session.groups[0];
/** The tab shown in the group last worked in. */
export const activeTab = (session: PanelSession): WorkTab => shownTab(focusedGroup(session));
export const sessionTabs = (session: PanelSession): WorkTab[] => session.groups.flatMap((group) => group.tabs);
export const groupOf = (session: PanelSession, tabId: string): TabGroup | undefined => session.groups.find((group) => group.tabs.some((tab) => tab.id === tabId));

const newTab = (id: string = crypto.randomUUID()): WorkTab => ({ id, entries: [{ kind: "newtab" }], index: 0 });
const newGroup = (id: string, tab: WorkTab, size = 1): TabGroup => ({ id, tabs: [tab], activeId: tab.id, size });
const firstGroup = (scope: string) => `${scope}:group`;
export const newPanelSession = (scope: string): PanelSession => ({ groups: [newGroup(firstGroup(scope), newTab(scope))], focusedId: firstGroup(scope) });

function nonEmpty<T>(list: readonly T[]): [T, ...T[]] | null {
  const [first, ...rest] = list;
  return first === undefined ? null : [first, ...rest];
}

function navigateTab(tab: WorkTab, page: PanelPage): WorkTab {
  const entries: [PanelPage, ...PanelPage[]] = [tab.entries[0], ...tab.entries.slice(1, tab.index + 1), page];
  return { ...tab, entries, index: entries.length - 1 };
}

function replacePage(tab: WorkTab, page: PanelPage): WorkTab {
  const replace = (entry: PanelPage, index: number) => (index === tab.index ? page : entry);
  return { ...tab, entries: [replace(tab.entries[0], 0), ...tab.entries.slice(1).map((entry, index) => replace(entry, index + 1))] };
}

function updateGroup(session: PanelSession, id: string, update: (group: TabGroup) => TabGroup): PanelSession {
  const [first, ...rest] = session.groups;
  const change = (group: TabGroup) => (group.id === id ? update(group) : group);
  return { ...session, groups: [change(first), ...rest.map(change)] };
}

const withTabs = (group: TabGroup, tabs: readonly WorkTab[]): TabGroup => ({ ...group, tabs: nonEmpty(tabs) ?? group.tabs });

/** The session with one tab changed, in whichever group holds it. */
function updateTab(session: PanelSession, id: string, update: (tab: WorkTab) => WorkTab): PanelSession {
  const group = groupOf(session, id);
  if (!group) return session;
  return updateGroup(session, group.id, (each) =>
    withTabs(
      each,
      each.tabs.map((tab) => (tab.id === id ? update(tab) : tab)),
    ),
  );
}

/** One tab shown in its group, and its group the one worked in. */
function selected(session: PanelSession, id: string): PanelSession {
  const group = groupOf(session, id);
  return group ? { ...updateGroup(session, group.id, (each) => ({ ...each, activeId: id })), focusedId: group.id } : session;
}

/** Moves one tab to the front of its group's track, keeping the others in order. */
function toFront(session: PanelSession, id: string): PanelSession {
  const group = groupOf(session, id);
  return group ? updateGroup(session, group.id, (each) => withTabs(each, movedBefore(each.tabs, id, each.tabs[0].id))) : session;
}

function reordered(session: PanelSession, id: string, beforeId: string | null): PanelSession {
  const group = groupOf(session, id);
  return group ? updateGroup(session, group.id, (each) => withTabs(each, movedBefore(each.tabs, id, beforeId))) : session;
}

function samePage(left: PanelPage, right: PanelPage): boolean {
  if (left.kind === "file" && right.kind === "file") return left.selection?.path === right.selection?.path;
  if (left.kind === "device" && right.kind === "device") return left.deviceId === right.deviceId;
  if (left.kind === "canvas" && right.kind === "canvas") return left.canvasId === right.canvasId;
  if (left.kind === "tool" && right.kind === "tool" && left.tool === "terminal") return right.tool === "terminal" && left.shell?.id === right.shell?.id;
  return pageType(left) === pageType(right);
}

/** The stack without one group, its height going to the group above it, or below when it was the first. Null for the panel's last group. */
function withoutGroup(session: PanelSession, id: string): PanelSession | null {
  const index = session.groups.findIndex((group) => group.id === id);
  const groups = nonEmpty(session.groups.filter((group) => group.id !== id));
  const gone = session.groups[index];
  if (!gone || !groups) return null;
  const heir = groups[Math.max(0, index - 1)] ?? groups[0];
  const next = { groups, focusedId: session.focusedId === id ? heir.id : session.focusedId };
  return updateGroup(next, heir.id, (group) => ({ ...group, size: group.size + gone.size }));
}

/**
 * The session without one tab: the tab before it in its group takes over when it was shown there. A group left empty
 * leaves the stack, and closing the panel's last tab leaves a new tab.
 */
function withoutTab(session: PanelSession, id: string, scope: string): PanelSession {
  const group = groupOf(session, id);
  if (!group) return session;
  const index = group.tabs.findIndex((tab) => tab.id === id);
  const tabs = nonEmpty(group.tabs.filter((tab) => tab.id !== id));
  if (!tabs) return withoutGroup(session, group.id) ?? newPanelSession(scope);
  const activeId = group.activeId === id ? (tabs[Math.max(0, index - 1)] ?? tabs[0]).id : group.activeId;
  return updateGroup(session, group.id, (each) => ({ ...each, tabs, activeId }));
}

/** A new group holding one tab, put above or below another, which gives it half its height. */
function split(session: PanelSession, scope: string, tab: WorkTab, beside: string, side: "above" | "below"): PanelSession {
  const index = session.groups.findIndex((group) => group.id === beside);
  const target = session.groups[index];
  if (!target) return session;
  const group = newGroup(`${scope}:group:${crypto.randomUUID()}`, tab, target.size / 2);
  const groups = session.groups.map((each) => (each.id === beside ? { ...each, size: target.size / 2 } : each));
  groups.splice(side === "above" ? index : index + 1, 0, group);
  return { groups: nonEmpty(groups) ?? session.groups, focusedId: group.id };
}

/** A tab carried out of its strip lands in another group, or a new one. It keeps its pages, and with them its shell and preview. */
function dropped(session: PanelSession, scope: string, id: string, drop: TabDrop): PanelSession {
  const source = groupOf(session, id);
  const tab = source?.tabs.find((each) => each.id === id);
  if (!source || !tab) return session;
  if ("group" in drop) {
    if (drop.group === source.id) return selected(reordered(session, id, drop.beforeId), id);
    const rest = withoutTab(session, id, scope);
    if (!rest.groups.some((group) => group.id === drop.group)) return session;
    return selected(
      updateGroup(rest, drop.group, (group) => withTabs(group, movedBefore([...group.tabs, tab], id, drop.beforeId))),
      id,
    );
  }
  // Alone in its group, the tab already stands where a split beside that group would put it.
  if (drop.beside === source.id && source.tabs.length === 1) return session;
  return split(withoutTab(session, id, scope), scope, tab, drop.beside, drop.side);
}

/** Whether the page shown still waits for the choice another page makes: a new tab takes anything, the canvas list a canvas. */
function waitsFor(shown: PanelPage, page: PanelPage): boolean {
  return shown.kind === "newtab" || (shown.kind === "canvas" && shown.canvasId === null && page.kind === "canvas");
}

function opened(session: PanelSession, scope: string, page: PanelPage, id?: string): PanelSession {
  const tabs = sessionTabs(session);
  const existing = id ? tabs.find((tab) => tab.id === id) : tabs.find((tab) => samePage(currentPage(tab), page));
  const shown = activeTab(session);
  const waiting = waitsFor(currentPage(shown), page) ? shown : null;
  const target = existing ?? (id ? null : waiting);
  if (target) {
    const next = selected(
      updateTab(session, target.id, (tab) => (samePage(currentPage(tab), page) ? replacePage(tab, page) : navigateTab(tab, page))),
      target.id,
    );
    return target === waiting && page.kind === "changes" ? toFront(next, target.id) : next;
  }
  const tab = navigateTab(newTab(id ?? `${scope}:tab:${crypto.randomUUID()}`), page);
  // Changes is the panel's first tab: it opens at the front of its group's track, and closes like any other.
  const into = (group: TabGroup): TabGroup => ({ ...group, tabs: page.kind === "changes" ? [tab, ...group.tabs] : [...group.tabs, tab] });
  return selected(updateGroup(session, focusedGroup(session).id, into), tab.id);
}

function added(session: PanelSession, scope: string, groupId: string): PanelSession {
  const tab = newTab(`${scope}:tab:${crypto.randomUUID()}`);
  const group = session.groups.find((each) => each.id === groupId) ?? focusedGroup(session);
  return selected(
    updateGroup(session, group.id, (each) => ({ ...each, tabs: [...each.tabs, tab] })),
    tab.id,
  );
}

function resized(session: PanelSession, sizes: Record<string, number>): PanelSession {
  const [first, ...rest] = session.groups;
  const size = (group: TabGroup): TabGroup => (sizes[group.id] === undefined ? group : { ...group, size: sizes[group.id]! });
  return { ...session, groups: [size(first), ...rest.map(size)] };
}

const showsDevice = (tab: WorkTab, deviceId: string) => {
  const page = currentPage(tab);
  return page.kind === "device" && page.deviceId === deviceId;
};

/** Every page of a tab that shows the canvas, under its new name. */
function renamedCanvas(tab: WorkTab, canvasId: string, name: string): WorkTab {
  const rename = (page: PanelPage): PanelPage => (page.kind === "canvas" && page.canvasId === canvasId ? { ...page, name } : page);
  return tab.entries.some((page) => page.kind === "canvas" && page.canvasId === canvasId) ? { ...tab, entries: [rename(tab.entries[0]), ...tab.entries.slice(1).map(rename)] } : tab;
}

const terminalShells = (tab: WorkTab) => tab.entries.flatMap((page) => (page.kind === "tool" && page.tool === "terminal" ? [page.shell ?? null] : []));

/**
 * A Terminal opened while another tab already holds the conversation's shell gets a shell of its own, numbered after
 * the others, so each Terminal tab is its own shell.
 */
function withOwnShell(session: PanelSession, tabId: string, page: PanelPage): PanelPage {
  if (page.kind !== "tool" || page.tool !== "terminal" || page.shell) return page;
  const others = sessionTabs(session)
    .filter((tab) => tab.id !== tabId)
    .flatMap(terminalShells);
  if (!others.includes(null)) return page;
  const number = Math.max(1, ...others.map((shell) => shell?.number ?? 1)) + 1;
  return { ...page, shell: { id: crypto.randomUUID(), number } };
}

function navigated(session: PanelSession, page: PanelPage, tabId: string): PanelSession {
  return selected(
    updateTab(session, tabId, (tab) => navigateTab(tab, withOwnShell(session, tab.id, page))),
    tabId,
  );
}

function pickedDevice(session: PanelSession, tabId: string, page: DevicePage): PanelSession {
  const existing = sessionTabs(session).find((tab) => tab.id !== tabId && samePage(currentPage(tab), page));
  if (existing) return selected(session, existing.id);
  return selected(
    updateTab(session, tabId, (tab) => navigateTab(tab, page)),
    tabId,
  );
}

/** A session saved before the panel split into groups: its tabs become the stack's one group. */
function migrated(persisted: unknown, version: number): { sessions: Record<string, PanelSession> } {
  const state = persisted as { sessions?: Record<string, unknown> } | null;
  if (version >= 2) return state as { sessions: Record<string, PanelSession> };
  const sessions = Object.entries(state?.sessions ?? {}).flatMap(([scope, saved]) => {
    const old = saved as { tabs?: WorkTab[]; activeId?: string } | null;
    const tabs = nonEmpty(old?.tabs ?? []);
    const group: TabGroup | null = tabs ? { id: firstGroup(scope), tabs, activeId: old?.activeId ?? tabs[0].id, size: 1 } : null;
    return group ? [[scope, { groups: [group], focusedId: group.id } satisfies PanelSession] as const] : [];
  });
  return { sessions: Object.fromEntries(sessions) };
}

interface PanelSessions {
  sessions: Record<string, PanelSession>;
  /** A new tab in a group, by default the one worked in last. */
  add: (scope: string, groupId?: string) => void;
  select: (scope: string, id: string) => void;
  /** Marks the group worked in, where pages asked for from elsewhere open. */
  focus: (scope: string, groupId: string) => void;
  close: (scope: string, id: string) => void;
  /** Puts a tab ahead of another in its group, or last. */
  reorder: (scope: string, id: string, beforeId: string | null) => void;
  /** Carries a tab into another group's strip, or into a new group above or below one. */
  moveTab: (scope: string, id: string, drop: TabDrop) => void;
  /** Each named group's share of the panel's height. */
  resize: (scope: string, sizes: Record<string, number>) => void;
  /** Shows a page in a tab, by default the one in front where the conversation last worked. */
  navigate: (scope: string, page: PanelPage, tabId?: string) => void;
  open: (scope: string, page: PanelPage, id?: string) => void;
  move: (scope: string, delta: number, tabId?: string) => void;
  reportBrowser: (scope: string, id: string, url: string, title: string) => void;
  /** A device chosen in a tab's picker: that tab shows it, unless another tab already does. */
  pickDevice: (scope: string, tabId: string, page: DevicePage) => void;
  /** Every tab showing this device leaves the conversation's panel. */
  dropDevice: (scope: string, deviceId: string) => void;
  /** A canvas's new name, on every tab of every conversation that shows it. */
  renameCanvas: (canvasId: string, name: string) => void;
}

/** Tabs belong to their conversation. Hiding the panel or visiting another thread preserves them. */
export const usePanelSessions = create<PanelSessions>()(
  persist(
    (set, get) => {
      const session = (scope: string) => get().sessions[scope] ?? newPanelSession(scope);
      const change = (scope: string, update: (session: PanelSession) => PanelSession) => {
        const sessions = get().sessions;
        const next = update(session(scope));
        const kept = Object.entries(sessions)
          .filter(([key]) => key !== scope)
          .slice(-99);
        set({ sessions: Object.fromEntries([...kept, [scope, next]]) });
      };
      const shift = (tab: WorkTab, delta: number): WorkTab => ({ ...tab, index: Math.max(0, Math.min(tab.entries.length - 1, tab.index + delta)) });
      return {
        sessions: {},
        add: (scope, groupId) => change(scope, (now) => added(now, scope, groupId ?? now.focusedId)),
        select: (scope, id) => change(scope, (now) => selected(now, id)),
        focus: (scope, groupId) => {
          if (focusedGroup(session(scope)).id !== groupId) change(scope, (now) => (now.groups.some((group) => group.id === groupId) ? { ...now, focusedId: groupId } : now));
        },
        close: (scope, id) => change(scope, (now) => withoutTab(now, id, scope)),
        reorder: (scope, id, beforeId) => change(scope, (now) => reordered(now, id, beforeId)),
        moveTab: (scope, id, drop) => change(scope, (now) => dropped(now, scope, id, drop)),
        resize: (scope, sizes) => change(scope, (now) => resized(now, sizes)),
        navigate: (scope, page, tabId) => change(scope, (now) => navigated(now, page, tabId ?? activeTab(now).id)),
        open: (scope, page, id) => change(scope, (now) => opened(now, scope, page, id)),
        move: (scope, delta, tabId) => change(scope, (now) => updateTab(now, tabId ?? activeTab(now).id, (tab) => shift(tab, delta))),
        reportBrowser: (scope, id, url, title) => change(scope, (now) => updateTab(now, id, (tab) => (currentPage(tab).kind === "browser" ? replacePage(tab, { kind: "browser", url, title }) : tab))),
        pickDevice: (scope, tabId, page) => change(scope, (now) => pickedDevice(now, tabId, page)),
        dropDevice: (scope, deviceId) => {
          const showing = sessionTabs(session(scope)).filter((tab) => showsDevice(tab, deviceId));
          if (showing.length > 0) change(scope, (now) => showing.reduce((next, tab) => withoutTab(next, tab.id, scope), now));
        },
        renameCanvas: (canvasId, name) => {
          const each = (saved: PanelSession): PanelSession => {
            const [first, ...rest] = saved.groups;
            const group = (one: TabGroup): TabGroup =>
              withTabs(
                one,
                one.tabs.map((tab) => renamedCanvas(tab, canvasId, name)),
              );
            return { ...saved, groups: [group(first), ...rest.map(group)] };
          };
          set({ sessions: Object.fromEntries(Object.entries(get().sessions).map(([scope, saved]) => [scope, each(saved)])) });
        },
      };
    },
    { name: "openorc.panel-sessions", version: 2, partialize: (state) => ({ sessions: state.sessions }), migrate: migrated },
  ),
);
