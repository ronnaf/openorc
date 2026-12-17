import { describe, expect, it } from "vitest";
import { WORKSPACE_ID, type Project, type Task, type ThreadSummary } from "@openorc/protocol";
import { groupLabel, groupTools, instructionsOf, panelDirectory, tabsFor, toolDetail, type PanelContext } from "./panel-tools";

const project = { id: "project", rootPath: "/repo" } as Project;
const task = { id: "task", worktreePath: null } as Task;
const thread = (worktreePath: string | null) => ({ id: "thread", workingDirectory: null, worktreePath }) as ThreadSummary;

describe("a task's panel folder", () => {
  it("is the worktree of the thread the task runs in", () => {
    expect(panelDirectory({ kind: "task", task, project, thread: thread("/worktrees/task") })).toBe("/worktrees/task");
  });

  it("is the project folder until that thread has a worktree, and for a task with no thread", () => {
    expect(panelDirectory({ kind: "task", task, project, thread: thread(null) })).toBe("/repo");
    expect(panelDirectory({ kind: "task", task, project })).toBe("/repo");
  });
});

describe("a thread's own tools", () => {
  const summary = { id: "thread", worktreePath: null, branch: null, orclingId: null } as ThreadSummary;

  it("lists a GitHub project's pull requests after its commits", () => {
    const tools = tabsFor({ kind: "thread", thread: summary, project: { ...project, gitRemote: "git@github.com:acme/studio.git" } });
    expect(tools.slice(tools.indexOf("commits"), tools.indexOf("commits") + 2)).toEqual(["commits", "pulls"]);
  });

  it("leaves them out where the project is not on GitHub, and puts them last where the thread has no commits of its own", () => {
    expect(tabsFor({ kind: "thread", thread: summary, project: { ...project, gitRemote: null } })).not.toContain("pulls");
    const detached = tabsFor({ kind: "thread", thread: { ...summary, worktreePath: "/w/pr-7" }, project: { ...project, gitRemote: "https://github.com/acme/studio" } });
    expect(detached.slice(-3)).toEqual(["pulls", "canvas", "device"]);
  });
});

describe("a thread not started yet", () => {
  const github = { ...project, gitRemote: "git@github.com:acme/studio.git" };
  const draft = (patch: Partial<Extract<PanelContext, { kind: "newthread" }>> = {}): PanelContext => ({
    kind: "newthread",
    project: github,
    workingDirectory: "/repo",
    changes: true,
    worktree: false,
    agent: "claude",
    claudeAccountId: "work",
    ...patch,
  });

  it("offers every tool that needs no conversation yet", () => {
    expect(groupTools(tabsFor(draft()))).toEqual([
      { group: "code", tools: ["changes", "file", "commits", "pulls"] },
      { group: "run", tools: ["terminal", "device"] },
      { group: "project", tools: ["memory", "instructions", "canvas"] },
    ]);
  });

  it("reads the chosen agent's instruction files in the folder it would start in, and none when it starts on OpenOrc Cloud", () => {
    expect(instructionsOf(draft())).toEqual({ threadId: null, project: { kind: "project", id: "project" }, agent: "claude", claudeAccountId: "work" });
    const workspace = { ...project, id: WORKSPACE_ID, rootPath: "/home" };
    expect(instructionsOf(draft({ project: workspace, workingDirectory: "/notes" }))).toMatchObject({ project: { kind: "project", id: WORKSPACE_ID, workingDirectory: "/notes" } });
    expect(tabsFor(draft({ agent: null }))).not.toContain("instructions");
    expect(instructionsOf(draft({ agent: null }))).toBeNull();
  });

  it("leaves Instructions out while it will start in a worktree, which is made from the last commit and not from the checkout's files", () => {
    const worktree = draft({ changes: false, worktree: true });
    expect(groupTools(tabsFor(worktree))).toEqual([
      { group: "code", tools: ["file", "pulls"] },
      { group: "run", tools: ["terminal", "device"] },
      { group: "project", tools: ["memory", "canvas"] },
    ]);
    expect(instructionsOf(worktree)).toBeNull();
  });
});

describe("a thread's New tab page", () => {
  const summary = { id: "thread", worktreePath: null, branch: null, orclingId: null } as ThreadSummary;

  it("groups the tools as Code, Thread, Run and Project, each in launcher order", () => {
    const tools = tabsFor({ kind: "thread", thread: summary, project: { ...project, gitRemote: "git@github.com:acme/studio.git" } });
    expect(groupTools(tools)).toEqual([
      { group: "code", tools: ["changes", "file", "commits", "pulls"] },
      { group: "thread", tools: ["overview", "plan", "tasks", "checkpoints"] },
      { group: "run", tools: ["terminal", "device"] },
      { group: "project", tools: ["memory", "instructions", "canvas"] },
    ]);
  });

  it("leaves out a group the panel offers nothing in, and names a task's own group for the task", () => {
    expect(groupTools(tabsFor({ kind: "project", project }))).toEqual([{ group: "code", tools: ["changes", "file"] }]);
    expect(groupLabel("thread", { kind: "task", task, project })).toBe("Task");
    expect(groupLabel("thread", { kind: "thread", thread: summary, project })).toBe("Thread");
  });

  it("says what Changes, Commits and Device hold and how many the other counted tools do, and nothing for an empty one", () => {
    const facts = { changes: 1, commits: 2, tasks: 2, pulls: 0, device: 1, canvas: 3 };
    expect((["changes", "commits", "tasks", "pulls", "device", "canvas", "file"] as const).map((tool) => toolDetail(tool, facts))).toEqual([
      { text: "1 file", running: false },
      { text: "2 to push", running: false },
      { text: "2", running: false },
      null,
      { text: "1 running", running: true },
      { text: "3", running: false },
      null,
    ]);
  });
});
