import { Db, projects, threads } from "@openorc/db";
import { describe, expect, it } from "vitest";
import type { DeviceSystem } from "../devices/system.js";
import { createThreadOverviewHandlers } from "../handlers/thread-overview.js";
import type { ThreadProcess } from "./machine-load.js";
import { ThreadServers, serverName, type ServerFolder } from "./thread-servers.js";

const NOW = 1_700_000_000_000;
/** The cores of the computer the tests' servers run on; ps tells each process's share of one. */
const CORES = 4;
const LISTENING = ["p4101", "f23", "n*:5173", "f24", "n[::1]:5173", "p4188", "f19", "n127.0.0.1:6006", "p5200", "f21", "n*:3000", "p77", "f8", "n*:5432", ""].join("\n");
const FOLDERS = ["p4101", "fcwd", "n/work/studio", "p4188", "fcwd", "n/work/studio/packages/ui", "p5200", "fcwd", "n/worktrees/studio/fix-nav/apps/web", "p77", "fcwd", "n/work/studio-old", ""].join(
  "\n",
);
// The storybook's share is written as ps writes it where a comma marks the decimals.
const PROCESSES = [
  "  4101     1   0.0 217088    12:30 node /work/studio/node_modules/.bin/vite",
  "  4188  4000   3,5 397312 01:02:03 node /work/studio/node_modules/storybook/bin/index.cjs dev -p 6006",
  "  5200  4000 112.5 512000    00:42 next-server (v15.1.0)",
  "    77     1   0.0  10240 2-00:00:00 postgres -D /data",
  "",
].join("\n");

// Vite works in esbuild and a script esbuild ran; the storybook was started from vite's own process and has a worker.
const WORKERS = [
  "     1     0   0.0   9000 9-00:00:00 /sbin/launchd",
  "   900     1  50.0 900000    30:00 /Applications/Other.app/Contents/MacOS/Other",
  "  4101     1   0.0 217088    12:30 node /work/studio/node_modules/.bin/vite",
  "  4102  4101  41.5  20480    12:29 /work/studio/node_modules/@esbuild/darwin-arm64/bin/esbuild --service",
  "  4103  4102   2,0   1024    00:05 sh -c tsc --noEmit",
  "  4188  4101   3,5 397312 01:02:03 node /work/studio/node_modules/storybook/bin/index.cjs dev -p 6006",
  "  4189  4188   1.0   2048    00:10 node /work/studio/node_modules/storybook/dist/worker.js",
  "",
].join("\n");

// The app itself, which is this process, runs under vite as it does from its source. Its agent checks types.
const APP = process.pid;
const UNDER_VITE = [
  "  4101     1   0.0 217088    12:30 node /work/studio/node_modules/.bin/vite",
  `  ${APP}  4101  10.0 100000    12:00 /Applications/App.app/Contents/MacOS/App`,
  `  6001  ${APP}   2.0  50000    10:00 /bin/claude -p`,
  "  6002  6001 300.0 800000    00:30 node /work/studio/node_modules/.bin/tsc --noEmit",
  "   900     1  50.0 900000    30:00 /Applications/Other.app/Contents/MacOS/Other",
  "",
].join("\n");
// The agent started the worktree's Next.js itself, and checks types beside it.
const AGENT_SERVES = [
  `  6001  ${APP}   2.0  50000    10:00 /bin/claude -p`,
  "  5200  6001 112.5 512000    00:42 next-server (v15.1.0)",
  "  5201  5200   7.5   1000    00:40 node /worktrees/studio/fix-nav/node_modules/next/dist/worker.js",
  "  6002  6001 300.0 800000    00:30 node /work/studio/node_modules/.bin/tsc --noEmit",
  "   900     1  50.0 900000    30:00 /Applications/Other.app/Contents/MacOS/Other",
  "",
].join("\n");

const VITE = { pid: 4101, port: 5173, name: "Vite", command: "node /work/studio/node_modules/.bin/vite", startedAt: NOW - 750_000, memoryBytes: 217088 * 1024 };
const STORYBOOK = { pid: 4188, port: 6006, name: "Storybook", command: "node /work/studio/node_modules/storybook/bin/index.cjs dev -p 6006", startedAt: NOW - 3_723_000, memoryBytes: 397312 * 1024 };
const NEXT = { pid: 5200, port: 3000, name: "Next.js", command: "next-server (v15.1.0)", startedAt: NOW - 42_000, memoryBytes: 512000 * 1024 };
const POSTGRES = { pid: 77, port: 5432, name: "postgres", command: "postgres -D /data", startedAt: NOW - 172_800_000, memoryBytes: 10240 * 1024 };

function system(signals: [number, string][] = [], processes = PROCESSES, folders = FOLDERS): DeviceSystem {
  const answers: Record<string, string> = { "-nP": LISTENING, "-a": folders };
  const run: DeviceSystem["run"] = async (command, args) =>
    ({ code: 0, stdout: command === "ps" ? processes : (answers[args[0] ?? ""] ?? ""), stderr: "" }) as Awaited<ReturnType<DeviceSystem["run"]>>;
  return { platform: "darwin", home: "/home", run, now: () => NOW, alive: () => false, signal: (pid, signal) => void signals.push([pid, signal]) } as Partial<DeviceSystem> as DeviceSystem;
}

describe("ThreadServers", () => {
  it("lists what listens from inside the folder, once per port, and nothing beside it", async () => {
    expect(await new ThreadServers(system(), null, CORES).list("/work/studio")).toEqual([VITE, STORYBOOK]);
  });

  it("stops a server the folder lists and refuses any other process", async () => {
    const signals: [number, string][] = [];
    const servers = new ThreadServers(system(signals), null, CORES);
    await servers.stop("/work/studio", 4188);
    expect(signals).toEqual([[4188, "SIGTERM"]]);
    await expect(servers.stop("/work/studio", 77)).rejects.toThrow("no longer running");
    expect(signals).toHaveLength(1);
  });

  const studio: ServerFolder = { path: "/work/studio", projectId: "studio", threadId: null };
  const worktree: ServerFolder = { path: "/worktrees/studio/fix-nav", projectId: "studio", threadId: "fix-nav" };

  it("lists the folders' servers with their share of a core, the busiest first, under the project or the thread whose worktree holds them", async () => {
    expect(await new ThreadServers(system(), null, CORES).listAcross([studio, worktree])).toEqual([
      { ...NEXT, cpuPercent: 112.5 / CORES, projectId: "studio", threadId: "fix-nav" },
      { ...STORYBOOK, cpuPercent: 3.5 / CORES, projectId: "studio", threadId: null },
      { ...VITE, cpuPercent: 0, projectId: "studio", threadId: null },
    ]);
  });

  it("counts what the app's agents run apart from a server the app itself runs under", async () => {
    const { servers, beside } = await new ThreadServers(system([], UNDER_VITE), null, CORES).readAcross([studio]);
    expect(servers).toEqual([{ ...VITE, memoryBytes: (217088 + 100000) * 1024, cpuPercent: 10 / CORES, projectId: "studio", threadId: null }]);
    expect([...beside.keys()].sort((left, right) => left - right)).toEqual([900, 6001, 6002]);
  });

  it("keeps a server an agent started as the server's cost, and out of what runs beside the servers", async () => {
    const { servers, beside } = await new ThreadServers(system([], AGENT_SERVES), null, CORES).readAcross([studio, worktree]);
    expect(servers).toEqual([{ ...NEXT, memoryBytes: (512000 + 1000) * 1024, cpuPercent: 120 / CORES, projectId: "studio", threadId: "fix-nav" }]);
    expect([...beside.keys()].sort((left, right) => left - right)).toEqual([900, 6001, 6002]);
  });

  it("tells a server's share of the whole processor, never more than all of it", async () => {
    const shares = async (cores: number) => (await new ThreadServers(system(), null, cores).listAcross([studio, worktree])).map((server) => server.cpuPercent);
    expect(await shares(10)).toEqual([11.25, 0.35, 0]);
    expect(await shares(1)).toEqual([100, 3.5, 0]);
  });

  it("lists a server under the longest folder that holds it, and equally busy ones by port", async () => {
    const nested: ServerFolder = { path: "/work/studio/packages/ui", projectId: "studio", threadId: "ui" };
    const old: ServerFolder = { path: "/work/studio-old", projectId: "old", threadId: null };
    expect(await new ThreadServers(system(), null, CORES).listAcross([studio, nested, old])).toEqual([
      { ...STORYBOOK, cpuPercent: 3.5 / CORES, projectId: "studio", threadId: "ui" },
      { ...VITE, cpuPercent: 0, projectId: "studio", threadId: null },
      { ...POSTGRES, cpuPercent: 0, projectId: "old", threadId: null },
    ]);
  });

  it("counts a server with every process it started, and one started under another for itself", async () => {
    expect(await new ThreadServers(system([], WORKERS), null, CORES).listAcross([studio])).toEqual([
      { ...VITE, memoryBytes: (217088 + 20480 + 1024) * 1024, cpuPercent: 43.5 / CORES, projectId: "studio", threadId: null },
      { ...STORYBOOK, memoryBytes: (397312 + 2048) * 1024, cpuPercent: 4.5 / CORES, projectId: "studio", threadId: null },
    ]);
    expect((await new ThreadServers(system([], WORKERS), null, CORES).list("/work/studio")).map((server) => server.memoryBytes)).toEqual([(217088 + 20480 + 1024) * 1024, (397312 + 2048) * 1024]);
  });

  it("stops a server with every process it started, and nothing beside them", async () => {
    const signals: [number, string][] = [];
    await new ThreadServers(system(signals, WORKERS), null, CORES).stopAcross([studio], 4188);
    expect(signals).toEqual([
      [4188, "SIGTERM"],
      [4189, "SIGTERM"],
    ]);
    signals.length = 0;
    await new ThreadServers(system(signals, WORKERS), null, CORES).stop("/work/studio", 4101);
    expect(signals.map(([pid]) => pid).sort()).toEqual([4101, 4102, 4103, 4188, 4189]);
  });

  it("stops a server an agent started with its workers, and leaves the agent and the app alone", async () => {
    const signals: [number, string][] = [];
    await new ThreadServers(system(signals, AGENT_SERVES), null, CORES).stopAcross([studio, worktree], 5200);
    expect(signals).toEqual([
      [5200, "SIGTERM"],
      [5201, "SIGTERM"],
    ]);
  });

  it("stops a server the app runs under, and leaves the app and its agents alone", async () => {
    const signals: [number, string][] = [];
    await new ThreadServers(system(signals, UNDER_VITE), null, CORES).stopAcross([studio], 4101);
    expect(signals).toEqual([[4101, "SIGTERM"]]);
  });

  it("leaves out a helper this app runs from its own folder", async () => {
    const processes = PROCESSES.replace("node /work/studio/node_modules/.bin/vite", "node /data/OpenOrc/devices/tools/agent-device/1.0.0/node_modules/agent-device/dist/daemon.js");
    expect(await new ThreadServers(system([], processes), "/data/OpenOrc/devices", CORES).list("/work/studio")).toEqual([STORYBOOK]);
    expect((await new ThreadServers(system([], processes), null, CORES).list("/work/studio")).map((server) => server.pid)).toEqual([4101, 4188]);
  });

  it("names a server whose folder's path holds a space by what it runs", async () => {
    const worktree = "/Users/sam/Library/Application Support/OpenOrc/worktrees/studio/fix-nav";
    const folders = FOLDERS.replace("n/work/studio\n", `n${worktree}/apps/api\n`);
    const processes = PROCESSES.replace("node /work/studio/node_modules/.bin/vite", `node --enable-source-maps ${worktree}/apps/api/dist/main`);
    expect((await new ThreadServers(system([], processes, folders), null, CORES).list(worktree)).map((server) => server.name)).toEqual(["main"]);
  });

  it("stops a server the folders list and refuses any other process", async () => {
    const signals: [number, string][] = [];
    const servers = new ThreadServers(system(signals), null, CORES);
    await servers.stopAcross([studio, worktree], 5200);
    expect(signals).toEqual([[5200, "SIGTERM"]]);
    await expect(servers.stopAcross([studio, worktree], 77)).rejects.toThrow("That server is no longer running.");
    expect(signals).toHaveLength(1);
  });
});

/** A process as Linux's /proc tells it, with the ticks of processor time it has used so far. */
const stat = (pid: number, ticks: number) => `${pid} (node) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 100 0 0`;

/** `made` as a Linux computer, whose /proc tells `reads` one after another, a second apart. */
function onLinux(made: DeviceSystem, reads: string[][]): DeviceSystem {
  let now = NOW;
  const run: DeviceSystem["run"] = async (command, args, options) =>
    command === "sh" ? { code: 0, stdout: (reads.shift() ?? []).join("\n"), stderr: "", timedOut: false } : made.run(command, args, options);
  return { ...made, platform: "linux", run, now: () => now, delay: async (ms: number) => void (now += ms) };
}

describe("computer.load and servers.stop", () => {
  function fixture(processes = PROCESSES, on = (made: DeviceSystem) => made) {
    const db = Db.memory();
    const signals: [number, string][] = [];
    const invalidated: string[][] = [];
    const agents: ThreadProcess[] = [];
    const handlers = createThreadOverviewHandlers({
      db,
      review: {} as Parameters<typeof createThreadOverviewHandlers>[0]["review"],
      invalidate: (keys) => void invalidated.push(keys),
      servers: new ThreadServers(on(system(signals, processes)), null, CORES),
      agents: () => agents,
    });
    const project = (name: string, rootPath: string) => projects.insert(db, { name, rootPath, gitRemote: null, defaultBranch: "main", settings: {} });
    const studio = project("studio", "/work/studio");
    const thread = threads.insert(db, { projectId: studio.id, title: "Fix the nav", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    threads.update(db, thread.id, { worktreePath: "/worktrees/studio/fix-nav" });
    return { db, handlers, signals, invalidated, agents, project, studio, thread };
  }

  it("lists every project's servers, a thread's worktree under the thread, and one project's when it is named", async () => {
    const { handlers, project, studio, thread } = fixture();
    const old = project("studio-old", "/work/studio-old");
    const everywhere = await handlers["computer.load"]({});
    expect(everywhere.servers.map((server) => [server.pid, server.projectId, server.threadId])).toEqual([
      [5200, studio.id, thread.id],
      [4188, studio.id, null],
      [4101, studio.id, null],
      [77, old.id, null],
    ]);
    expect((await handlers["computer.load"]({ projectId: old.id })).servers).toEqual([{ ...POSTGRES, cpuPercent: 0, projectId: old.id, threadId: null }]);
  });

  it("tells each thread with its agent and the commands it runs, a server it started with the servers", async () => {
    const { handlers, agents, project, studio, thread } = fixture(AGENT_SERVES);
    const old = project("studio-old", "/work/studio-old");
    agents.push({ threadId: thread.id, pid: 6001 }, { threadId: "a-thread-since-deleted", pid: 900 });
    const load = await handlers["computer.load"]({});
    expect(load.servers.map((server) => [server.pid, server.cpuPercent])).toEqual([[5200, 120 / CORES]]);
    expect(load.threads).toEqual([{ threadId: thread.id, projectId: studio.id, cpuPercent: 302 / CORES, memoryBytes: 850000 * 1024, jobs: [{ name: "tsc", runningSeconds: 30 }] }]);
    expect((await handlers["computer.load"]({ projectId: old.id })).threads).toEqual([]);
  });

  it("lists nothing for a project taken off the list or one with no folder on this computer", async () => {
    const { db, handlers, project } = fixture();
    const removed = project("studio-old", "/work/studio-old");
    projects.setListed(db, removed.id, false);
    project("cloud", "");
    expect((await handlers["computer.load"]({})).servers.map((server) => server.pid)).toEqual([5200, 4188, 4101]);
    expect(await handlers["computer.load"]({ projectId: removed.id })).toEqual({ servers: [], threads: [] });
    expect(await handlers["computer.load"]({ projectId: "held-in-the-cloud" })).toEqual({ servers: [], threads: [] });
  });

  it("tells each server and thread by its share now on Linux, and stops a server there without waiting to measure it", async () => {
    const reads = [
      [stat(5200, 1000), stat(5201, 40), stat(6001, 10), stat(6002, 900)],
      [stat(5200, 1100), stat(5201, 40), stat(6001, 10), stat(6002, 950)],
    ];
    const { handlers, agents, thread, signals } = fixture(AGENT_SERVES, (made) => onLinux(made, reads));
    agents.push({ threadId: thread.id, pid: 6001 });
    const load = await handlers["computer.load"]({});
    expect(load.servers.map((server) => [server.pid, server.cpuPercent])).toEqual([[5200, 100 / CORES]]);
    expect(load.threads.map((each) => each.cpuPercent)).toEqual([50 / CORES]);
    expect(await handlers["servers.stop"]({ pid: 5200 })).toBeNull();
    expect(signals).toEqual([
      [5200, "SIGTERM"],
      [5201, "SIGTERM"],
    ]);
  });

  it("stops a server the projects list, reads the list again, and refuses any other process", async () => {
    const { handlers, signals, invalidated } = fixture();
    await expect(handlers["servers.stop"]({ pid: 77 })).rejects.toThrow("That server is no longer running.");
    expect(signals).toEqual([]);
    expect(await handlers["servers.stop"]({ pid: 5200 })).toBeNull();
    expect(signals).toEqual([[5200, "SIGTERM"]]);
    expect(invalidated).toEqual([["servers"]]);
  });
});

describe("serverName", () => {
  it("names the framework, else the script, else the program", () => {
    expect(serverName("next-server (v15.1.0)")).toBe("Next.js");
    expect(serverName("node /x/node_modules/.bin/../electron-vite/bin/electron-vite.js dev")).toBe("electron-vite");
    expect(serverName("node serve.cjs")).toBe("serve.cjs");
    expect(serverName("python3 -m http.server 8765")).toBe("http.server");
    expect(serverName("/usr/local/bin/caddy run")).toBe("caddy");
    const data = "/Users/sam/Library/Application Support/OpenOrc/worktrees/api";
    expect(serverName(`${data}/.venv/bin/python ${data}/.venv/bin/uvicorn main:app`, `${data}/services/web`)).toBe("uvicorn");
    expect(serverName("node /Users/d/dev/vite-project/server.js")).toBe("server.js");
  });

  it("does not take a module loaded first for the script", () => {
    expect(serverName("node --require /x/suppress-warnings.cjs script.js")).toBe("script.js");
    expect(serverName("node -r ./register.cjs --import /x/hooks.mjs --enable-source-maps api/server.mjs --port 4000")).toBe("server.mjs");
    expect(serverName("node --require=/x/suppress-warnings.cjs script.js")).toBe("script.js");
    expect(serverName("node --require /x/suppress-warnings.cjs /x/node_modules/vitest/dist/workers/forks.js")).toBe("Vitest");
  });
});
