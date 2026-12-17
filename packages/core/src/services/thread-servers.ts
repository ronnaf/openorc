import { realpath } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { projects, threadFolders, type Db } from "@openorc/db";
import type { LocalServer, ThreadServer } from "@openorc/protocol";
import { costsUnder, elapsedSeconds, rootOver, runningProcesses, shareOfProcessor, startedBy, type ProcessRead, type RunningProcess } from "../devices/process-tree.js";
import { nodeSystem, terminateAll, type DeviceSystem } from "../devices/system.js";

/** What a person calls a server, by the program that runs it. A storybook runs on vite, so it is asked first. */
const KNOWN: [name: string, programs: string[]][] = [
  ["Storybook", ["storybook"]],
  ["Next.js", ["next", "next-server"]],
  ["Vite", ["vite"]],
  ["Astro", ["astro"]],
  ["Nuxt", ["nuxt", "nuxi"]],
  ["Remix", ["remix"]],
  ["Expo", ["expo", "metro"]],
  ["Vitest", ["vitest"]],
  ["webpack", ["webpack", "webpack-dev-server"]],
  ["Wrangler", ["wrangler"]],
  ["Rails", ["rails", "puma"]],
];
/** Programs that run someone else's script, which names the server better than they do. */
const RUNTIMES = new Set(["node", "bun", "deno", "tsx", "python", "python3", "ruby", "php"]);
/** Flags of a runtime whose next word is a module it loads first, not the script it runs. */
const PRELOADS = new Set(["--require", "-r", "--import", "--loader", "--experimental-loader"]);
const program = (word: string) => path.basename(word).replace(/\.[cm]?[jt]s$/, "");

/** Stands in for a space inside a path while a command line is cut into words; no command line holds it. */
const HELD = "\0";

/**
 * A command line's words. ps joins them with spaces, so a path with a space in it reads as several words. The folder
 * the process runs in is known whole, and what a server runs lies in it or in a folder above it, as every worktree
 * lies under Application Support: each of those folders' paths stays one word.
 */
function commandWords(command: string, cwd: string): string[] {
  let kept = command;
  for (let end = cwd.length; end > 0; end = cwd.lastIndexOf(path.sep, end - 1)) {
    const folder = cwd.slice(0, end);
    if (/\s/.test(path.basename(folder))) kept = kept.replaceAll(folder, folder.replace(/\s/g, HELD));
  }
  return kept
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replaceAll(HELD, " "));
}

/**
 * A server's name from its command line: the framework when one runs it, else its script, else the program itself.
 * `cwd` is the folder it runs in, which keeps a path with a space in it whole.
 */
export function serverName(command: string, cwd = ""): string {
  const words = commandWords(command, cwd);
  const programs = new Set(words.map(program));
  const known = KNOWN.find(([, names]) => names.some((name) => programs.has(name) || command.includes(`node_modules/${name}/`)));
  if (known) return known[0];
  const [first = "", ...rest] = words;
  const script = RUNTIMES.has(path.basename(first)) ? rest.find((word, index) => !word.startsWith("-") && !PRELOADS.has(rest[index - 1] ?? "")) : undefined;
  if (!script) return path.basename(first);
  // A package's own program reads as its name; a script of the project's keeps its file name.
  return script.includes("node_modules/") ? program(script) : path.basename(script);
}

/** lsof's field output, a `p` line for each process and an `n` line for each of its files: every value `read` finds, by process. */
function byProcess<T>(printed: string, read: (name: string) => T | null): Map<number, T[]> {
  const found = new Map<number, T[]>();
  let pid = 0;
  for (const line of printed.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    const value = line.startsWith("n") ? read(line.slice(1)) : null;
    if (value !== null && pid) found.set(pid, [...(found.get(pid) ?? []), value]);
  }
  return found;
}

const OWN = new Set([process.pid, process.ppid]);
/** Whether this app started the process itself, as it does each agent. */
const startedByApp = ({ parent }: RunningProcess) => parent === process.pid;
const inside = (root: string, folder: string) => folder === root || folder.startsWith(root + path.sep);
/** The folder as lsof names it, symlinks resolved; one that is gone keeps its path. */
const real = (folder: string) => realpath(folder).catch(() => folder);

/** A folder servers are listed for: a project's own, or the worktree of the thread `threadId` names. */
export interface ServerFolder {
  path: string;
  projectId: string;
  threadId: string | null;
}

/**
 * Every folder the projects' servers are listed for: each listed project's own, then each worktree a thread of one
 * works in. A project with no folder on this computer has none, and neither has Workspace, which is no project.
 */
export function serverFolders(db: Db): ServerFolder[] {
  const roots = projects
    .list(db)
    .filter((project) => project.rootPath)
    .map((project): ServerFolder => ({ path: project.rootPath, projectId: project.id, threadId: null }));
  const listed = new Set(roots.map((root) => root.projectId));
  return [...roots, ...threadFolders(db).filter((folder) => listed.has(folder.projectId))];
}

/** A listening server as one read of the computer finds it: the folder it runs in, and the share of the computer's processor it uses with what it started. */
interface Listening {
  server: ThreadServer;
  cwd: string;
  cpuPercent: number;
}

/**
 * One read of the computer: its listening servers, every process running, and the processes each of which is counted
 * with what it started, apart from anything above it: every server, and everything this app started itself.
 */
interface Reading {
  listening: Listening[];
  running: Map<number, RunningProcess>;
  apart: Set<number>;
}

/** What listens from inside the folders, with every process the same read found running beside those servers. */
export interface ServersRead {
  servers: LocalServer[];
  /** Every process but the listed servers and what counts toward them. */
  beside: Map<number, RunningProcess>;
}

/**
 * What listens on a port from inside a folder: dev servers an agent or the person started there. Read with lsof and
 * ps, so a computer without them, as Windows is, lists nothing.
 */
export class ThreadServers {
  constructor(
    private readonly system: DeviceSystem = nodeSystem,
    /** The folder this app runs its own helpers from, such as the daemon agents drive devices through. */
    private readonly ownTools: string | null = null,
    /** The computer's processor cores. ps tells a share of one of them; a server's share is told of them all. */
    readonly cores: number = availableParallelism(),
  ) {}

  /** What listens from inside one folder, by port. */
  async list(folder: string): Promise<ThreadServer[]> {
    const [{ listening }, root] = await Promise.all([this.read(), real(folder)]);
    const servers = listening.filter(({ cwd }) => inside(root, cwd)).map(({ server }) => server);
    return servers.sort((left, right) => left.port - right.port);
  }

  /**
   * What listens from inside any of the folders, the busiest first, then by port. Each is listed under the longest
   * folder that holds it, so one in a worktree inside its project's folder names the worktree's thread. Of two folders
   * at one path, the first holds it.
   */
  async listAcross(folders: ServerFolder[]): Promise<LocalServer[]> {
    return folders.length === 0 ? [] : (await this.readAcross(folders)).servers;
  }

  /**
   * `listAcross`, with what the same read found running beside the servers it lists. What a thread's agent costs is
   * counted from those processes, so nothing a listed server is told with is told again.
   */
  async readAcross(folders: ServerFolder[], measure: ProcessRead = {}): Promise<ServersRead> {
    const [{ listening, running, apart }, known] = await Promise.all([this.read(measure), Promise.all(folders.map(async (folder) => ({ ...folder, path: await real(folder.path) })))]);
    const servers: LocalServer[] = [];
    for (const { server, cwd, cpuPercent } of listening) {
      const [nearest] = known.filter((folder) => inside(folder.path, cwd)).sort((left, right) => right.path.length - left.path.length);
      if (nearest) servers.push({ ...server, cpuPercent, projectId: nearest.projectId, threadId: nearest.threadId });
    }
    const listed = new Set(servers.map((server) => server.pid));
    const beside = [...running].filter(([pid]) => {
      const counted = rootOver(pid, running, apart);
      return counted === null || !listed.has(counted);
    });
    return { servers: servers.sort((left, right) => right.cpuPercent - left.cpuPercent || left.port - right.port), beside: new Map(beside) };
  }

  /** Stops a server the folder's list names, and nothing else. */
  async stop(folder: string, pid: number): Promise<void> {
    await this.stopListed(await this.list(folder), pid);
  }

  /** Stops a server the folders' list names, and nothing else. */
  async stopAcross(folders: ServerFolder[], pid: number): Promise<void> {
    await this.stopListed(await this.listAcross(folders), pid);
  }

  /**
   * Stops a listed server with every process it started: a server does its work in those, and they do not all end
   * with it. This app is left alone when it runs under the server it stops, and ends as that server does. A server an
   * agent started runs under the app too, so what is stopped is each process the server is nearer to than the app.
   */
  private async stopListed(listed: ThreadServer[], pid: number): Promise<void> {
    if (!listed.some((server) => server.pid === pid)) throw new Error("That server is no longer running.");
    const running = await runningProcesses(this.system);
    const roots = new Set([pid, ...OWN]);
    await terminateAll(this.system, [pid, ...startedBy(running, pid).filter((each) => rootOver(each, running, roots) === pid)]);
  }

  /**
   * Every server listening on this computer, once per port, in one read of lsof and ps that every list shares. Each
   * is told with what it costs: its own process and every process it started. What this app started is counted apart:
   * an agent's work is its thread's cost, not that of a server the app itself runs under, as it does when run from its
   * source.
   */
  private async read(measure: ProcessRead = {}): Promise<Reading> {
    const open = await this.system.run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], { timeoutMs: 5000 });
    const ports = byProcess(open.stdout, (name) => Number(name.slice(name.lastIndexOf(":") + 1)) || null);
    const [folders, running] = await Promise.all([
      ports.size > 0 ? this.system.run("lsof", ["-a", "-d", "cwd", "-Fn", "-p", [...ports.keys()].join(",")], { timeoutMs: 5000 }) : null,
      runningProcesses(this.system, measure),
    ]);
    const cwds = byProcess(folders?.stdout ?? "", (name) => name);
    const served = new Map<number, { cwd: string; own: RunningProcess }>();
    for (const pid of ports.keys()) {
      const [cwd] = cwds.get(pid) ?? [];
      const own = running.get(pid);
      if (cwd && own && !this.ours(pid, own)) served.set(pid, { cwd, own });
    }
    const apart = new Set([...served.keys(), ...[...running].flatMap(([pid, started]) => (startedByApp(started) ? [pid] : []))]);
    const costs = costsUnder(running, apart);
    const listening: Listening[] = [];
    for (const [pid, { cwd, own }] of served) {
      const cost = costs.get(pid) ?? own;
      const facts = { pid, name: serverName(own.command, cwd), command: own.command, startedAt: this.system.now() - elapsedSeconds(own.elapsed) * 1000, memoryBytes: cost.memoryBytes };
      const cpuPercent = shareOfProcessor(cost.cpuPercent, this.cores);
      for (const port of new Set(ports.get(pid))) listening.push({ server: { ...facts, port }, cwd, cpuPercent });
    }
    return { listening, running, apart };
  }

  /**
   * Whether a listening process is this app's own: the app, an agent it started, or a helper it runs from its own
   * folder. Those answer on ports of their own; they are not what a folder serves.
   */
  private ours(pid: number, own: RunningProcess): boolean {
    return OWN.has(pid) || startedByApp(own) || (this.ownTools !== null && own.command.includes(this.ownTools + path.sep));
  }
}
