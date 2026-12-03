import { describe, expect, it } from "vitest";
import type { DeviceSystem } from "../devices/system.js";
import { ThreadServers, serverName } from "./thread-servers.js";

const NOW = 1_700_000_000_000;
const LISTENING = ["p4101", "f23", "n*:5173", "f24", "n[::1]:5173", "p4188", "f19", "n127.0.0.1:6006", "p77", "f8", "n*:5432", ""].join("\n");
const FOLDERS = ["p4101", "fcwd", "n/work/studio", "p4188", "fcwd", "n/work/studio/packages/ui", "p77", "fcwd", "n/work/studio-old", ""].join("\n");
const PROCESSES = [
  "  4101     1 217088    12:30 node /work/studio/node_modules/.bin/vite",
  "  4188  4000 397312 01:02:03 node /work/studio/node_modules/storybook/bin/index.cjs dev -p 6006",
  "    77     1  10240 2-00:00:00 postgres -D /data",
  "",
].join("\n");

function system(signals: [number, string][] = []): DeviceSystem {
  const answers: Record<string, string> = { "-nP": LISTENING, "-a": FOLDERS };
  const run: DeviceSystem["run"] = async (command, args) =>
    ({ code: 0, stdout: command === "ps" ? PROCESSES : (answers[args[0] ?? ""] ?? ""), stderr: "" }) as Awaited<ReturnType<DeviceSystem["run"]>>;
  return { platform: "darwin", home: "/home", run, now: () => NOW, alive: () => false, signal: (pid, signal) => void signals.push([pid, signal]) } as Partial<DeviceSystem> as DeviceSystem;
}

describe("ThreadServers", () => {
  it("lists what listens from inside the folder, once per port, and nothing beside it", async () => {
    expect(await new ThreadServers(system()).list("/work/studio")).toEqual([
      { pid: 4101, port: 5173, name: "Vite", command: "node /work/studio/node_modules/.bin/vite", startedAt: NOW - 750_000, memoryBytes: 217088 * 1024 },
      { pid: 4188, port: 6006, name: "Storybook", command: "node /work/studio/node_modules/storybook/bin/index.cjs dev -p 6006", startedAt: NOW - 3_723_000, memoryBytes: 397312 * 1024 },
    ]);
  });

  it("stops a server the folder lists and refuses any other process", async () => {
    const signals: [number, string][] = [];
    const servers = new ThreadServers(system(signals));
    await servers.stop("/work/studio", 4188);
    expect(signals).toEqual([[4188, "SIGTERM"]]);
    await expect(servers.stop("/work/studio", 77)).rejects.toThrow("no longer running");
    expect(signals).toHaveLength(1);
  });
});

describe("serverName", () => {
  it("names the framework, else the script, else the program", () => {
    expect(serverName("next-server (v15.1.0)")).toBe("Next.js");
    expect(serverName("node /x/node_modules/.bin/../electron-vite/bin/electron-vite.js dev")).toBe("electron-vite");
    expect(serverName("node serve.cjs")).toBe("serve.cjs");
    expect(serverName("python3 -m http.server 8765")).toBe("http.server");
    expect(serverName("/usr/local/bin/caddy run")).toBe("caddy");
    expect(serverName("node /Users/d/dev/vite-project/server.js")).toBe("server.js");
  });

  it("does not take a module loaded first for the script", () => {
    expect(serverName("node --require /x/suppress-warnings.cjs script.js")).toBe("script.js");
    expect(serverName("node -r ./register.cjs --import /x/hooks.mjs --enable-source-maps api/server.mjs --port 4000")).toBe("server.mjs");
    expect(serverName("node --require=/x/suppress-warnings.cjs script.js")).toBe("script.js");
    expect(serverName("node --require /x/suppress-warnings.cjs /x/node_modules/vitest/dist/workers/forks.js")).toBe("Vitest");
  });
});
