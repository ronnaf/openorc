import { realpath } from "node:fs/promises";
import path from "node:path";
import type { ThreadServer } from "@openorc/protocol";
import { nodeSystem, terminate, type DeviceSystem } from "../devices/system.js";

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

/** A server's name from its command line: the framework when one runs it, else its script, else the program itself. */
export function serverName(command: string): string {
  const words = command.split(/\s+/).filter(Boolean);
  const programs = new Set(words.map(program));
  const known = KNOWN.find(([, names]) => names.some((name) => programs.has(name) || command.includes(`node_modules/${name}/`)));
  if (known) return known[0];
  const [first = "", ...rest] = words;
  const script = RUNTIMES.has(path.basename(first)) ? rest.find((word, index) => !word.startsWith("-") && !PRELOADS.has(rest[index - 1] ?? "")) : undefined;
  if (!script) return path.basename(first);
  // A package's own program reads as its name; a script of the project's keeps its file name.
  return script.includes("node_modules/") ? program(script) : path.basename(script);
}

/** `[[dd-]hh:]mm:ss`, as ps says how long a process has run, in seconds. */
function elapsedSeconds(etime: string): number {
  const [clock = "", days] = etime.split("-").reverse();
  const [seconds = 0, minutes = 0, hours = 0] = clock.split(":").reverse().map(Number);
  return Number(days ?? 0) * 86_400 + hours * 3600 + minutes * 60 + seconds;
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
const inside = (root: string, folder: string) => folder === root || folder.startsWith(root + path.sep);

/**
 * What listens on a port from inside one folder: dev servers an agent or the person started there. Read with lsof and
 * ps, so a computer without them, as Windows is, lists nothing.
 */
export class ThreadServers {
  constructor(private readonly system: DeviceSystem = nodeSystem) {}

  async list(folder: string): Promise<ThreadServer[]> {
    const listening = await this.system.run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], { timeoutMs: 5000 });
    const ports = byProcess(listening.stdout, (name) => Number(name.slice(name.lastIndexOf(":") + 1)) || null);
    if (ports.size === 0) return [];
    const pids = [...ports.keys()].join(",");
    const [folders, processes, root] = await Promise.all([
      this.system.run("lsof", ["-a", "-d", "cwd", "-Fn", "-p", pids], { timeoutMs: 5000 }),
      this.system.run("ps", ["-o", "pid=,ppid=,rss=,etime=,command=", "-p", pids], { timeoutMs: 5000 }),
      realpath(folder).catch(() => folder),
    ]);
    const here = new Set([...byProcess(folders.stdout, (name) => name)].filter(([, [cwd = ""]]) => inside(root, cwd)).map(([pid]) => pid));
    const servers: ThreadServer[] = [];
    for (const line of processes.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const [pid, parent, rss] = [Number(match[1]), Number(match[2]), Number(match[3])];
      // This app and the agents it started answer on ports of their own; they are not what the thread serves.
      if (!here.has(pid) || OWN.has(pid) || parent === process.pid) continue;
      const command = match[5]!.trim();
      for (const port of new Set(ports.get(pid))) {
        servers.push({ pid, port, name: serverName(command), command, startedAt: this.system.now() - elapsedSeconds(match[4]!) * 1000, memoryBytes: rss * 1024 });
      }
    }
    return servers.sort((left, right) => left.port - right.port);
  }

  /** Stops a server the folder's list names, and nothing else. */
  async stop(folder: string, pid: number): Promise<void> {
    if (!(await this.list(folder)).some((server) => server.pid === pid)) throw new Error("That server is no longer running.");
    await terminate(this.system, pid);
  }
}
