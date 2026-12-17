import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { runningProcesses } from "./process-tree.js";
import { nodeSystem, type DeviceSystem } from "./system.js";

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform === "win32")("reads the letters of a command line as they were written, whatever locale the app was opened with", async () => {
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) vi.stubEnv(name, undefined);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)", "größe", "./сборка"], { stdio: "ignore" });
  try {
    expect((await runningProcesses(nodeSystem)).get(child.pid!)?.command).toContain("größe ./сборка");
  } finally {
    child.kill();
  }
});

/** A process as Linux's /proc tells it: its name in brackets, then its fields, `user` and `kernel` the ticks of processor time it has used so far. */
const stat = (pid: number, name: string, user: number, kernel: number) => `${pid} (${name}) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 ${user} ${kernel} 0 0 20 0 1 0 100 0 0`;

/** A Linux computer, whose ps tells each process's share over its whole life, and whose /proc tells `reads` one after another. */
function linux(ps: string, reads: string[][]): DeviceSystem {
  let now = 0;
  const run: DeviceSystem["run"] = async (command) => ({ code: 0, stdout: command === "ps" ? ps : (reads.shift() ?? []).join("\n"), stderr: "", timedOut: false });
  return { platform: "linux", run, now: () => now, delay: async (ms: number) => void (now += ms) } as Partial<DeviceSystem> as DeviceSystem;
}

it("tells a process's share of a core now on Linux, not its share over its whole life as ps there does", async () => {
  const ps = ["   42     1  50.0  2048 1-00:00:00 node dev", "    7     1  80.0  1024 2-00:00:00 idle-now", "   99    42  10.0   512    00:01 node new", ""].join("\n");
  const before = [stat(42, "node (dev) x", 800, 200), stat(7, "idle-now", 90_000, 10_000)];
  const after = [stat(42, "node (dev) x", 900, 250), stat(7, "idle-now", 90_000, 10_000), stat(99, "node", 25, 5)];
  const running = await runningProcesses(linux(ps, [before, after]), { sharesNow: true });
  expect([...running].map(([pid, { cpuPercent }]) => [pid, cpuPercent])).toEqual([
    [42, 150],
    [7, 0],
    [99, 30],
  ]);
});

it("reads Linux's processes at once, with the shares ps tells, when their shares now are not asked for", async () => {
  const system = linux("   42     1  50.0  2048 1-00:00:00 node dev\n", []);
  const asked = vi.spyOn(system, "run");
  const running = await runningProcesses(system);
  expect(running.get(42)?.cpuPercent).toBe(50);
  expect(asked.mock.calls.map(([command]) => command)).toEqual(["ps"]);
  expect(system.now()).toBe(0);
});
