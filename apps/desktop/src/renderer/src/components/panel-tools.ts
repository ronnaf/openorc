import { WORKSPACE_ID, type AgentKind, type Project, type ProjectScope, type RpcParams, type Task, type ThreadSummary } from "@openorc/protocol";
import { fileCount, pageLabel, panelToolLabels, tabsFor as sharedTabsFor, type PanelTool } from "@openorc/client";
import type { FileSelection, PanelTab } from "../lib/layout";
import { pageType, type PanelPage } from "../lib/panel-tabs";
import { onGitHub } from "../lib/pull-requests";
import { fileIcon } from "./FileGlyph";
import { BookText, Brain, Canvas, FileDiff, FileText, Folder, GitCommitHorizontal, GitPullRequest, Globe, History, ListTodo, Orcling, Pulse, SlidersHorizontal, Smartphone, Terminal } from "./icons";

export type PanelContext =
  | { kind: "thread"; thread: ThreadSummary; project: Project; task?: Task }
  /** `thread`: the one the task runs in, whose folder the task's terminal and files are in. */
  | { kind: "task"; task: Task; project: Project; thread?: ThreadSummary | null | undefined }
  | { kind: "project"; project: Project }
  /**
   * `worktree`: it will start in a new worktree instead of `workingDirectory`. `agent` and `claudeAccountId`: the ones
   * chosen to start it. `agent` is null on OpenOrc Cloud, whose machine runs it.
   */
  | { kind: "newthread"; project: Project; workingDirectory: string; changes: boolean; worktree: boolean; agent: AgentKind | null; claudeAccountId: string };

export const panelTools = {
  newtab: { label: panelToolLabels.newtab, icon: Globe },
  overview: { label: "Overview", icon: Pulse },
  browser: { label: panelToolLabels.browser, icon: Globe },
  changes: { label: panelToolLabels.changes, icon: FileDiff },
  terminal: { label: panelToolLabels.terminal, icon: Terminal },
  file: { label: panelToolLabels.file, icon: Folder },
  plan: { label: panelToolLabels.plan, icon: FileText },
  tasks: { label: panelToolLabels.tasks, icon: ListTodo },
  task: { label: panelToolLabels.task, icon: SlidersHorizontal },
  commits: { label: panelToolLabels.commits, icon: GitCommitHorizontal },
  pulls: { label: "Pull requests", icon: GitPullRequest },
  checkpoints: { label: panelToolLabels.checkpoints, icon: History },
  memory: { label: panelToolLabels.memory, icon: Brain },
  instructions: { label: panelToolLabels.instructions, icon: BookText },
  orcling: { label: panelToolLabels.orcling, icon: Orcling },
  device: { label: "Device", icon: Smartphone },
  canvas: { label: "Canvas", icon: Canvas },
} satisfies Record<PanelTab, { label: string; icon: typeof Globe }>;

export function panelScope(context: PanelContext): string {
  if (context.kind === "thread") return `thread:${context.thread.id}`;
  if (context.kind === "task") return `task:${context.task.id}`;
  return `${context.kind}:${context.project.id}`;
}

/** The shell a Terminal page shows: the conversation's own, or the one its tab opened for itself. */
export function terminalId(context: PanelContext, page: Extract<PanelPage, { kind: "tool" }>): string {
  const base = context.kind === "newthread" ? `${panelScope(context)}:${panelDirectory(context)}` : panelScope(context);
  return page.shell ? `${base}:shell:${page.shell.id}` : base;
}

const threadDirectory = (thread: ThreadSummary, project: Project) => thread.workingDirectory ?? thread.worktreePath ?? project.rootPath;

export function panelDirectory(context: PanelContext): string {
  if (context.kind === "newthread") return context.workingDirectory;
  if (context.kind === "thread") return threadDirectory(context.thread, context.project);
  if (context.kind === "task") return context.thread ? threadDirectory(context.thread, context.project) : (context.task.worktreePath ?? context.project.rootPath);
  return context.project.rootPath;
}

/** The folder a new thread would start in: the one chosen for a Workspace conversation, any other project's checkout. */
function newThreadFolder(context: Extract<PanelContext, { kind: "newthread" }>): ProjectScope {
  const { id } = context.project;
  return id === WORKSPACE_ID ? { kind: "project", id, workingDirectory: context.workingDirectory } : { kind: "project", id };
}

export function panelFileScope(context: PanelContext): FileSelection["scope"] {
  if (context.kind === "thread") return { kind: "thread", id: context.thread.id };
  if (context.kind === "task") return { kind: "task", id: context.task.id };
  if (context.kind === "newthread") return newThreadFolder(context);
  return { kind: "project", id: context.project.id };
}

/**
 * Whose instruction files the panel shows: its thread's, or before one starts, those its chosen agent would read. None
 * before a worktree start: that folder is made from the last commit, so the checkout's files are not the ones it reads.
 */
export function instructionsOf(context: PanelContext): RpcParams<"instructions.list"> | null {
  if (context.kind === "thread") return { threadId: context.thread.id };
  if (context.kind !== "newthread" || !context.agent || context.worktree) return null;
  return { threadId: null, project: newThreadFolder(context), agent: context.agent, claudeAccountId: context.claudeAccountId };
}

/** A tool every OpenOrc app has, which a cloud thread's server may hold back. The rest are this window's own. */
export const sharedTool = (tool: PanelTab): tool is PanelTool => tool in panelToolLabels;

/** The project's pull requests stand after its commits, or last where a thread has no commits of its own. */
function withPullRequests(tools: PanelTab[]): PanelTab[] {
  const commits = tools.indexOf("commits");
  const at = commits === -1 ? tools.length : commits + 1;
  return [...tools.slice(0, at), "pulls", ...tools.slice(at)];
}

/** The project's canvases are kept on this computer, so a cloud thread has none at hand. */
const drawsHere = (context: PanelContext) => context.kind !== "thread" || context.thread.owner?.brain !== "hosted";

/**
 * Available tools are launchers, never tabs opened on the user's behalf. Overview, a thread's facts on one page, the
 * pull requests of a project on GitHub, the project's canvases and the Device panel are the desktop's own.
 */
export function tabsFor(context: PanelContext): PanelTab[] {
  const tools: PanelTab[] = sharedTabsFor(context);
  if (context.kind === "project") return tools;
  const own: PanelTab[] = drawsHere(context) ? ["canvas", "device"] : ["device"];
  if (context.kind === "task") return [...tools, ...own];
  const listed = onGitHub(context.project.gitRemote) ? withPullRequests(tools) : tools;
  return context.kind === "thread" ? ["overview", ...listed, ...own] : [...listed, ...own];
}

/** A tool a panel launches: any but the New tab and Preview pages, which the tab strip and the address bar open. */
type Launcher = Exclude<PanelTab, "newtab" | "browser">;
const launcher = (tool: PanelTab): tool is Launcher => tool !== "newtab" && tool !== "browser";

/** The New tab page's groups: what the code holds, the conversation's own record, what runs, and what the project keeps. */
const toolGroup = {
  changes: "code",
  file: "code",
  commits: "code",
  pulls: "code",
  overview: "thread",
  task: "thread",
  plan: "thread",
  tasks: "thread",
  checkpoints: "thread",
  orcling: "thread",
  terminal: "run",
  device: "run",
  memory: "project",
  instructions: "project",
  canvas: "project",
} as const satisfies Record<Launcher, string>;

export type ToolGroup = (typeof toolGroup)[Launcher];
const groupOrder: readonly ToolGroup[] = ["code", "thread", "run", "project"];

/** A New tab page's tools in their groups, each in launcher order. A group the panel offers nothing in is left out. */
export function groupTools(tools: readonly PanelTab[]): { group: ToolGroup; tools: Launcher[] }[] {
  const offered = tools.filter(launcher);
  return groupOrder.map((group) => ({ group, tools: offered.filter((tool) => toolGroup[tool] === group) })).filter((each) => each.tools.length > 0);
}

/** A group's name on the page. A task's panel holds the task's own record where a thread's holds the thread's. */
export function groupLabel(group: ToolGroup, context: PanelContext): string {
  if (group === "thread") return context.kind === "task" ? "Task" : "Thread";
  return { code: "Code", run: "Run", project: "Project" }[group];
}

/** The tools whose New tab row says what they hold. */
const countedTools = ["changes", "commits", "pulls", "tasks", "device", "canvas"] as const satisfies readonly PanelTab[];
type CountedTool = (typeof countedTools)[number];
const counted = (tool: PanelTab): tool is CountedTool => countedTools.some((each) => each === tool);

/** How much a thread has in each counted tool: absent until read. Commits counts the ones origin lacks. */
export type ToolFacts = Partial<Record<CountedTool, number>>;

/** What a row says its tool holds. `running` marks something live on this computer, as a running simulator is. */
export type ToolDetail = { text: string; running: boolean };

/**
 * What a listed tool holds, said at the end of its row: Changes its files, Commits the ones waiting to be pushed, Device
 * what runs, the rest how many.
 */
export function toolDetail(tool: PanelTab, facts: ToolFacts | null): ToolDetail | null {
  const count = facts && counted(tool) ? facts[tool] : undefined;
  if (!count) return null;
  if (tool === "changes") return { text: fileCount(count), running: false };
  if (tool === "commits") return { text: `${count} to push`, running: false };
  if (tool === "device") return { text: `${count} running`, running: true };
  return { text: String(count), running: false };
}

/** A tab's name: a page's title or host, a shell's number, a file's name, else its tool's. */
export function tabLabel(page: PanelPage): string {
  if (page.kind === "browser") return pageLabel(page);
  if (page.kind === "tool" && page.shell) return `${panelTools.terminal.label} ${page.shell.number}`;
  if (page.kind === "file" && page.selection) return page.selection.path.split(/[\\/]/).pop() ?? page.selection.path;
  if (page.kind === "device" && page.deviceId) return page.name;
  if (page.kind === "canvas" && page.canvasId) return page.name;
  return panelTools[page.kind === "tool" ? page.tool : page.kind].label;
}

/** A tab's mark: a file page shows what kind of file it holds, any other page its tool. */
export function pageIcon(page: PanelPage): typeof Globe {
  if (page.kind === "file" && page.selection) return fileIcon(page.selection.path);
  return panelTools[pageType(page)].icon;
}
