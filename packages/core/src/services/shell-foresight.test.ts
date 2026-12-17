import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellEnvironment, parseSourceTrace, type ShellProbeResult } from "./shell-environment.js";
import { ShellForesight, type KeptShell } from "./shell-foresight.js";

let root: string;
let home: string;
let bin: string;
let shell: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "openorc-foresight-"));
  home = path.join(root, "home");
  bin = path.join(root, "bin");
  shell = path.join(root, "zsh");
  await mkdir(home);
  await mkdir(bin);
  await writeFile(shell, "");
  await writeFile(path.join(home, ".zshrc"), "export PATH=...\n");
  await writeFile(path.join(home, "tools.sh"), "export TOOLS=1\n");
  await executable(path.join(bin, "claude"));
  vi.stubEnv("HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function executable(file: string) {
  await writeFile(file, "#!/bin/sh\n");
  await chmod(file, 0o755);
}

const none = { claude: null, codex: null, opencode: null, omp: null, cursor: null, pi: null, antigravity: null, fx: null };
/** What the login zsh says: PATH, where claude is, and the files it read. */
const answer = (): ShellProbeResult => ({ path: bin, binaries: { ...none, claude: path.join(bin, "claude") }, read: [path.join(home, ".zshrc"), path.join(home, "tools.sh")] });

/** The kept answer, counting each write. */
function memory() {
  const rows = new Map<string, KeptShell>();
  const kept = {
    writes: 0,
    read: (name: string) => rows.get(name),
    write: (name: string, value: KeptShell) => {
      rows.set(name, structuredClone(value));
      kept.writes++;
    },
  };
  return kept;
}

/** One start of the app: the shell answers `probed`, and what it says is kept by the time the start is over. */
async function launch(kept: ReturnType<typeof memory>, probed: () => ShellProbeResult = answer) {
  const environment = new ShellEnvironment({ probe: async () => probed(), shell: () => shell, env: { PATH: "/usr/bin" }, foresight: new ShellForesight(kept) });
  const foreseen = await environment.foreseen();
  const writes = kept.writes;
  const result = await environment.refresh();
  await vi.waitFor(() => expect(kept.writes).toBe(writes + 1));
  return { foreseen, published: result.snapshot };
}

describe("telling the login shell's answer before it gives it", () => {
  it("foresees exactly the snapshot the shell then publishes, once two starts gave the same answer from the same files", async () => {
    const kept = memory();
    expect((await launch(kept)).foreseen, "nothing kept yet").toBeNull();
    expect((await launch(kept)).foreseen, "one answer is not yet settled").toBeNull();
    const { foreseen, published } = await launch(kept);
    expect(foreseen).toEqual(published);
  });

  it("waits for the shell when a file it read changed", async () => {
    const kept = memory();
    await launch(kept);
    await launch(kept);
    await writeFile(path.join(home, "tools.sh"), "export PATH=/elsewhere:$PATH\n");
    expect((await launch(kept)).foreseen).toBeNull();
  });

  it("still foresees after another shell rewrote zsh's completion cache, which never sets PATH", async () => {
    const kept = memory();
    const dump = path.join(home, ".zcompdump");
    await writeFile(dump, "#files: 1\n");
    const withDump = () => ({ ...answer(), read: [path.join(home, ".zshrc"), path.join(home, "tools.sh"), dump] });
    await launch(kept, withDump);
    await launch(kept, withDump);
    await writeFile(dump, "#files: 1200\n");
    const { foreseen, published } = await launch(kept, withDump);
    expect(foreseen).toEqual(published);
  });

  it("waits for the shell when a startup file it never read appears", async () => {
    const kept = memory();
    await launch(kept);
    await launch(kept);
    await writeFile(path.join(home, ".zlogin"), "export PATH=/elsewhere:$PATH\n");
    expect((await launch(kept)).foreseen).toBeNull();
  });

  it("waits for the shell when a harness is installed, moved or removed on its PATH", async () => {
    const kept = memory();
    await launch(kept);
    await launch(kept);
    await executable(path.join(bin, "codex"));
    expect((await launch(kept)).foreseen, "codex installed").toBeNull();
  });

  it("never foresees a shell whose answer moves on its own, or one that cannot say what it read", async () => {
    const kept = memory();
    let run = 0;
    const fresh = () => ({ ...answer(), path: `${bin}:${path.join(root, `per-shell-${run}`)}` });
    for (run = 0; run < 3; run++) await launch(kept, fresh);
    expect((await launch(kept, fresh)).foreseen).toBeNull();

    const silent = memory();
    const { read: _read, ...unsaid } = answer();
    for (let each = 0; each < 3; each++) await launch(silent, () => unsaid);
    expect((await launch(silent, () => unsaid)).foreseen).toBeNull();
  });
});

describe("parseSourceTrace", () => {
  it("lists each file zsh sourced, and gives up when a PS4 hides one", () => {
    expect(parseSourceTrace("+/etc/zprofile:1> <sourcetrace>\nnvm: ok\n+/Users/d/.zshrc:1> <sourcetrace>\n+/Users/d/.zshrc:1> <sourcetrace>\n")).toEqual(["/etc/zprofile", "/Users/d/.zshrc"]);
    expect(parseSourceTrace("% <sourcetrace>\n")).toBeUndefined();
  });
});
