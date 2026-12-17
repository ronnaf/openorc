import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Db, projects } from "@openorc/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelCatalog, SystemInfo } from "@openorc/protocol";
import { answeredEarly, foreseenAnswer, type Foresight } from "./early-reads.js";
import { OpenOrc } from "./openorc.js";
import type { ShellProbeResult } from "./services/shell-environment.js";

const none = { claude: null, codex: null, opencode: null, omp: null, cursor: null, pi: null, antigravity: null, fx: null };
const roots: string[] = [];
const cores: OpenOrc[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A core whose login shell answers only when `answer` is called, as a slow profile does. */
async function opened() {
  const root = mkdtempSync(path.join(os.tmpdir(), "openorc-early-reads-"));
  roots.push(root);
  let answer: (result: ShellProbeResult) => void = () => {};
  const shell = new Promise<ShellProbeResult>((resolve) => (answer = resolve));
  const core = await OpenOrc.open({ dataDir: path.join(root, "data"), ephemeral: true, transport: { push: () => {} }, shellProbe: () => shell });
  cores.push(core);
  return { core, answer: () => answer({ path: process.env["PATH"] ?? "", binaries: none }) };
}

const settled = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 300))]);

describe("a start before the login shell has answered", () => {
  it("answers reads of this Mac's ledger at once", async () => {
    const { core, answer } = await opened();
    expect(await settled(core.handle({ type: "rpc", id: 1, method: "threads.list", params: {} }))).toBe(true);
    expect(await settled(core.handle({ type: "rpc", id: 2, method: "projects.list", params: {} }))).toBe(true);
    const resolved = core.handle({ type: "rpc", id: 3, method: "threads.resolvedCount", params: { projectIds: [], quietBefore: 0 } });
    expect(await settled(resolved)).toBe(true);
    expect(await resolved).toMatchObject({ type: "rpc.result", result: 0 });
    answer();
    await core.started;
  });

  it("holds what launches, what the account answers and a thread this Mac doesn't hold until the shell has answered", async () => {
    const { core, answer } = await opened();
    const held = [
      core.handle({ type: "rpc", id: 1, method: "runs.start", params: { threadId: "t", agent: "claude", mode: "act", permissionMode: "autonomous", prompt: "hello" } }),
      core.handle({ type: "rpc", id: 2, method: "account.status", params: {} }),
      core.handle({ type: "rpc", id: 3, method: "threads.get", params: { id: "a-cloud-thread" } }),
    ];
    for (const call of held) expect(await settled(call)).toBe(false);
    expect(core.environment.current().revision, "nothing ran on the launcher's environment").toBe(0);
    answer();
    await core.started;
    for (const call of held) expect(await settled(call)).toBe(true);
    expect(core.environment.current().revision).toBe(1);
  });
});

describe("which calls a start answers before the login shell", () => {
  it("is the ledger's reads of what this Mac holds, and nothing that launches or that the account answers", () => {
    const db = Db.memory();
    const project = projects.insert(db, { name: "repo", rootPath: "/tmp/repo", gitRemote: null, defaultBranch: "main", settings: {} });
    const early = (method: string, params: unknown = {}) => answeredEarly(db, { type: "rpc", id: 1, method, params } as never);
    expect(early("threads.list")).toBe(true);
    expect(early("threads.resolvedCount", { projectIds: [project.id], quietBefore: 0 })).toBe(true);
    expect(early("projects.get", { id: project.id }), "a project of this Mac").toBe(true);
    expect(early("projects.get", { id: "openorc-cloud:elsewhere" }), "a project only the cloud has").toBe(false);
    expect(early("threads.get", { id: "a-cloud-thread" })).toBe(false);
    for (const method of ["runs.start", "threads.start", "terminal.open", "account.status", "spaces.status", "system.info", "agents.models"]) expect(early(method), method).toBe(false);
  });
});

describe("what a start tells a window before it is done", () => {
  const info = { dataDir: "/tmp/example-data" } as unknown as SystemInfo;
  const catalog = { models: [{ id: "model-a" }] } as unknown as ModelCatalog;
  const kept = (): Foresight => ({ systemInfo: vi.fn(async () => info), modelCatalog: vi.fn(async () => catalog) });
  const ask = (method: string, params: unknown, foresight = kept()) => foreseenAnswer({ type: "rpc", id: 1, method, params } as never, foresight);

  it("answers the agent checks and the model lists from what the last start kept, each with the tag windows read it again by", async () => {
    const foresight = kept();
    expect(await ask("system.info", { claudeAccountId: "work" }, foresight)).toEqual({ result: info, tag: "system" });
    expect(foresight.systemInfo).toHaveBeenCalledWith("work");
    expect(await ask("agents.modelCatalog", { agent: "codex", claudeAccountId: "work" }, foresight)).toEqual({ result: catalog, tag: "models" });
    expect(foresight.modelCatalog).toHaveBeenCalledWith("codex", "work");
    // The plain list is the catalog's models.
    expect(await ask("agents.models", {}, foresight)).toEqual({ result: catalog.models, tag: "models" });
  });

  it("leaves to the start a refresh, what nothing was kept for, params it would refuse, and every other call", async () => {
    const foresight = kept();
    expect(await ask("system.info", { refresh: true }, foresight)).toBeUndefined();
    expect(await ask("system.info", { refresh: "yes" }, foresight)).toBeUndefined();
    expect(await ask("agents.models", { agent: "no-such-agent" }, foresight)).toBeUndefined();
    expect(await ask("threads.list", {}, foresight)).toBeUndefined();
    expect(foresight.systemInfo).not.toHaveBeenCalled();
    expect(foresight.modelCatalog).not.toHaveBeenCalled();
    const nothing: Foresight = { systemInfo: async () => undefined, modelCatalog: async () => undefined };
    expect(await ask("system.info", {}, nothing)).toBeUndefined();
    expect(await ask("agents.modelCatalog", {}, nothing)).toBeUndefined();
  });
});
