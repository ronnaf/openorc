import { ClaudeAdapter, RunHandle } from "@openorc/agents";
import { threads } from "@openorc/db";
import { commitAll, git } from "@openorc/git";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OpenOrc } from "../openorc.js";
import { rpcClient } from "../rpc-test-client.js";

let dataDir: string;
let core: OpenOrc;
const call = rpcClient(() => core);

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "openorc-settings-"));
  core = await OpenOrc.create({ dataDir: path.join(dataDir, "data"), ephemeral: true, transport: { push: () => {} } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("keeps a Claude session's dev server running when Keep accounts separate changes, and starts it again at its next quiet turn", async () => {
  const repo = path.join(dataDir, "repo");
  await mkdir(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(path.join(repo, "README.md"), "# served\n");
  await commitAll(repo, "init");
  const project = await core.projects.import(repo);
  const handles: RunHandle[] = [];
  const adapter = vi.spyOn(ClaudeAdapter.prototype, "start").mockImplementation((spec) => {
    let finish!: (code: number) => void;
    const done = new Promise<number>((resolve) => (finish = resolve));
    const handle: RunHandle = new RunHandle(spec.runId, {
      send: async () => {},
      interrupt() {},
      close() {
        handle.emit("exit", 0);
        finish(0);
      },
      done,
    });
    handles.push(handle);
    return handle;
  });
  const conversation = async (title: string) => {
    const thread = threads.insert(core.db, { projectId: project.id, title, agent: "claude", model: "fixture", mode: "act", permissionMode: "trusted" });
    const run = await core.runs.start({ scope: { task: null, thread }, project, agent: "claude", model: "fixture", mode: "act", permissionMode: "trusted", prompt: "Start", resume: false });
    const handle = handles.at(-1)!;
    handle.emit("event", { type: "session.started", runId: run.id, ts: Date.now(), agent: "claude", externalSessionId: title, model: "fixture" });
    return { thread, run, handle };
  };
  const serving = await conversation("Serving");
  serving.handle.emit("event", { type: "background.updated", runId: serving.run.id, ts: Date.now(), running: 0, commands: [{ id: "b1", description: "Serve the preview" }] });
  const resting = await conversation("Resting");
  for (const { run, handle } of [serving, resting]) handle.emit("event", { type: "turn.completed", runId: run.id, ts: Date.now(), turnId: "first", status: "success", durationMs: 0 });
  await vi.waitFor(() => expect([serving, resting].map(({ run }) => core.runs.isBusy(run.id))).toEqual([false, false]));

  await call("app.settings.set", { claudeAccountsSeparate: true });
  await vi.waitFor(() => expect(core.runs.isLive(resting.run.id)).toBe(false));
  expect(core.runs.isLive(serving.run.id)).toBe(true);

  // With the server gone, the next message starts a process on what Settings now says.
  serving.handle.emit("event", { type: "background.updated", runId: serving.run.id, ts: Date.now(), running: 0, commands: [] });
  await vi.waitFor(() => expect(core.runs.threadBackgroundCommands(serving.thread.id)).toEqual([]));
  await core.runs.send(serving.run.id, "Carry on");
  expect(adapter).toHaveBeenCalledTimes(3);
  expect(adapter).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "Carry on" }), expect.anything());
  expect(core.runs.isLive(serving.run.id)).toBe(false);
});
