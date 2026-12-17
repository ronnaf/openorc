import { beforeEach, expect, it } from "vitest";
import { activeTab, currentPage, newPanelSession, sessionTabs, shownTab, usePanelSessions, type PanelPage } from "./panel-tabs";

const scope = "thread:one";
const changes: PanelPage = { kind: "changes", selection: null };
const terminal: PanelPage = { kind: "tool", tool: "terminal" };
const session = () => usePanelSessions.getState().sessions[scope] ?? newPanelSession(scope);
const actions = () => usePanelSessions.getState();

beforeEach(() => usePanelSessions.setState({ sessions: {} }));

it("starts with one new tab and opens a tool in that tab", () => {
  expect(sessionTabs(session())).toHaveLength(1);
  expect(currentPage(activeTab(session()))).toEqual({ kind: "newtab" });
  actions().navigate(scope, changes);
  expect(sessionTabs(session())).toHaveLength(1);
  expect(currentPage(activeTab(session()))).toEqual(changes);
  actions().move(scope, -1);
  expect(currentPage(activeTab(session()))).toEqual({ kind: "newtab" });
  actions().move(scope, 1);
  expect(currentPage(activeTab(session()))).toEqual(changes);
});

it("keeps multiple tabs and each conversation's history independent", () => {
  actions().navigate(scope, changes);
  const first = activeTab(session()).id;
  actions().add(scope);
  actions().navigate(scope, terminal);
  const second = activeTab(session()).id;
  actions().navigate("thread:two", { kind: "tool", tool: "memory" });
  actions().select(scope, first);
  expect(currentPage(activeTab(session()))).toEqual(changes);
  actions().select(scope, second);
  expect(currentPage(activeTab(session()))).toEqual(terminal);
  expect(sessionTabs(session())).toHaveLength(2);
});

it("selects an adjacent tab on close and replaces the last tab with a new tab", () => {
  actions().navigate(scope, terminal);
  actions().add(scope);
  actions().navigate(scope, changes);
  actions().close(scope, activeTab(session()).id);
  expect(currentPage(activeTab(session()))).toEqual(terminal);
  actions().close(scope, activeTab(session()).id);
  expect(sessionTabs(session())).toHaveLength(1);
  expect(currentPage(activeTab(session()))).toEqual({ kind: "newtab" });
});

it("reuses the requested tool without duplicating its history or another tab", () => {
  actions().open(scope, changes);
  actions().add(scope);
  actions().open(scope, changes);
  expect(sessionTabs(session())).toHaveLength(2);
  expect(activeTab(session()).entries).toHaveLength(2);
  expect(activeTab(session()).id).toBe(scope);
});

it("opens a canvas in the canvas list in front, which Back returns to, and leaves a list behind another tab alone", () => {
  const list: PanelPage = { kind: "canvas", canvasId: null, name: "Canvas" };
  const landing: PanelPage = { kind: "canvas", canvasId: "landing", name: "Landing" };
  const flows: PanelPage = { kind: "canvas", canvasId: "flows", name: "Flows" };
  actions().navigate(scope, list);
  actions().open(scope, landing);
  expect(sessionTabs(session())).toHaveLength(1);
  expect(currentPage(activeTab(session()))).toEqual(landing);
  actions().move(scope, -1);
  expect(currentPage(activeTab(session()))).toEqual(list);
  actions().open(scope, terminal);
  actions().open(scope, flows);
  expect(sessionTabs(session()).map((tab) => currentPage(tab))).toEqual([list, terminal, flows]);
});

it("keeps each opened file's selection and discards forward history after navigation", () => {
  const first: PanelPage = { kind: "file", selection: { path: "first.ts", scope: { kind: "thread", id: "one" } } };
  const second: PanelPage = { kind: "file", selection: { path: "second.ts", scope: { kind: "thread", id: "one" } } };
  actions().open(scope, first);
  actions().open(scope, second);
  expect(sessionTabs(session())).toHaveLength(2);
  actions().move(scope, -1);
  actions().navigate(scope, terminal);
  actions().move(scope, 1);
  expect(currentPage(activeTab(session()))).toEqual(terminal);
  expect(currentPage(sessionTabs(session())[0]!)).toEqual(first);
});

it("restores the agent's native preview tab and updates only that page's title", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  const second = activeTab(session()).id;
  actions().open(scope, { kind: "browser", url: "", title: "" }, second);
  actions().reportBrowser(scope, second, "https://example.com", "Example");
  actions().select(scope, scope);
  expect(currentPage(activeTab(session()))).toEqual(changes);
  actions().select(scope, second);
  expect(currentPage(activeTab(session()))).toEqual({ kind: "browser", url: "https://example.com", title: "Example" });
  expect(JSON.parse(localStorage.getItem("openorc.panel-sessions") ?? "{}").state.sessions[scope].groups[0].tabs).toHaveLength(2);
});

it("opens Changes at the front of the track, and it closes like any tab", () => {
  actions().open(scope, terminal);
  actions().open(scope, { kind: "tool", tool: "memory" });
  actions().open(scope, changes);
  expect(sessionTabs(session()).map((tab) => currentPage(tab))).toEqual([changes, terminal, { kind: "tool", tool: "memory" }]);
  expect(currentPage(activeTab(session()))).toEqual(changes);
  actions().close(scope, activeTab(session()).id);
  expect(sessionTabs(session()).map((tab) => currentPage(tab))).toEqual([terminal, { kind: "tool", tool: "memory" }]);
});

it("moves a blank tab that opens Changes to the front", () => {
  actions().open(scope, terminal);
  actions().add(scope);
  actions().open(scope, changes);
  expect(sessionTabs(session())).toHaveLength(2);
  expect(currentPage(sessionTabs(session())[0]!)).toEqual(changes);
  expect(activeTab(session()).id).toBe(sessionTabs(session())[0]!.id);
});

it("restores a saved session in its saved order and leaves Changes alone on an agent reveal", () => {
  const saved = {
    groups: [
      {
        id: "group",
        tabs: [
          { id: "b", entries: [terminal], index: 0 },
          { id: "a", entries: [changes], index: 0 },
        ],
        activeId: "b",
        size: 1,
      },
    ],
    focusedId: "group",
  } as const;
  usePanelSessions.setState({ sessions: { [scope]: structuredClone(saved) as never } });
  expect(sessionTabs(session()).map((tab) => tab.id)).toEqual(["b", "a"]);
  actions().open(scope, { kind: "browser", url: "", title: "" }, scope);
  expect(sessionTabs(session()).map((tab) => tab.id)).toEqual(["b", "a", scope]);
  expect(currentPage(sessionTabs(session())[1]!)).toEqual(changes);
});

it("gives each further Terminal tab a numbered shell of its own, while opening Terminal finds the conversation's shell", () => {
  actions().navigate(scope, terminal);
  actions().add(scope);
  actions().navigate(scope, terminal);
  const second = currentPage(activeTab(session()));
  expect(second).toMatchObject({ kind: "tool", tool: "terminal", shell: { number: 2 } });
  actions().add(scope);
  actions().navigate(scope, terminal);
  expect(currentPage(activeTab(session()))).toMatchObject({ shell: { number: 3 } });
  expect(second.kind === "tool" && second.shell?.id).not.toBe(currentPage(activeTab(session())).kind === "tool" && (currentPage(activeTab(session())) as { shell?: { id: string } }).shell?.id);
  // A request for the Terminal, such as signing in, lands on the conversation's own shell.
  actions().open(scope, terminal);
  expect(currentPage(activeTab(session()))).toEqual(terminal);
  expect(sessionTabs(session())).toHaveLength(3);
});

it("puts a dragged tab ahead of another or last, keeping the open tab open", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  actions().navigate(scope, terminal);
  actions().add(scope);
  const [first, second, third] = sessionTabs(session()).map((tab) => tab.id) as [string, string, string];
  actions().reorder(scope, third, first);
  expect(sessionTabs(session()).map((tab) => tab.id)).toEqual([third, first, second]);
  actions().reorder(scope, third, null);
  expect(sessionTabs(session()).map((tab) => tab.id)).toEqual([first, second, third]);
  expect(activeTab(session()).id).toBe(third);
});

const groups = () => session().groups.map((group) => ({ pages: group.tabs.map((tab) => currentPage(tab)), shown: currentPage(shownTab(group)), size: group.size }));

it("splits a tab off into a group of its own above or below another, which gives it half its height", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  actions().navigate(scope, terminal);
  const tab = activeTab(session()).id;
  actions().moveTab(scope, tab, { beside: session().groups[0].id, side: "below" });
  expect(groups()).toEqual([
    { pages: [changes], shown: changes, size: 0.5 },
    { pages: [terminal], shown: terminal, size: 0.5 },
  ]);
  // A group's last tab cannot split it: it already stands alone.
  actions().moveTab(scope, tab, { beside: session().groups[1]!.id, side: "above" });
  expect(session().groups).toHaveLength(2);
  expect(currentPage(activeTab(session()))).toEqual(terminal);
});

it("carries a tab into another group, and a group left empty gives its height to its neighbour", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  actions().navigate(scope, terminal);
  const tab = activeTab(session()).id;
  actions().moveTab(scope, tab, { beside: session().groups[0].id, side: "below" });
  actions().moveTab(scope, tab, { group: session().groups[0].id, beforeId: scope });
  expect(groups()).toEqual([{ pages: [terminal, changes], shown: terminal, size: 1 }]);
});

it("opens what is asked for in the group last worked in, finding a tab already open in any group", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  actions().navigate(scope, terminal);
  actions().moveTab(scope, activeTab(session()).id, { beside: session().groups[0].id, side: "below" });
  actions().focus(scope, session().groups[0].id);
  actions().open(scope, { kind: "tool", tool: "memory" });
  expect(groups().map((group) => group.pages)).toEqual([[changes, { kind: "tool", tool: "memory" }], [terminal]]);
  actions().open(scope, terminal);
  expect(session().focusedId).toBe(session().groups[1]!.id);
  expect(sessionTabs(session())).toHaveLength(3);
});

it("closes a group with its last tab, and the panel's last tab still leaves a new tab", () => {
  actions().navigate(scope, changes);
  actions().add(scope);
  actions().navigate(scope, terminal);
  const tab = activeTab(session()).id;
  actions().moveTab(scope, tab, { beside: session().groups[0].id, side: "above" });
  actions().close(scope, tab);
  expect(groups()).toEqual([{ pages: [changes], shown: changes, size: 1 }]);
  actions().close(scope, activeTab(session()).id);
  expect(groups()).toEqual([{ pages: [{ kind: "newtab" }], shown: { kind: "newtab" }, size: 1 }]);
});

it("keeps tabs saved before the panel had groups, as its one group", async () => {
  const saved = { tabs: [{ id: "b", entries: [terminal], index: 0 }], activeId: "b" };
  localStorage.setItem("openorc.panel-sessions", JSON.stringify({ state: { sessions: { [scope]: saved } }, version: 1 }));
  await usePanelSessions.persist.rehydrate();
  expect(groups()).toEqual([{ pages: [terminal], shown: terminal, size: 1 }]);
});
