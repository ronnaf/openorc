import { Db, projects, teamTaskThreads, threadQueue, threads } from "@openorc/db";
import type { WaitingTaskRun } from "@openorc/hosted";
import type { SpaceProject } from "@openorc/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamColumnRuns } from "./team-column-runs.js";

let folder: string;
let db: Db;
let localId: string;
let waiting: WaitingTaskRun[];
let paired: SpaceProject[];
let listener: ((spaceId: string) => void) | null;
const claim = vi.fn(async (_spaceId: string, _id: string) => true);
const noFolder = vi.fn(async (_spaceId: string, _id: string) => {});
const finished = vi.fn(async (_spaceId: string, _id: string) => {});
const failed = vi.fn(async (_spaceId: string, _id: string, _reason: string) => {});
const activity = vi.fn((_threadId: string): "idle" | "running" | "waiting" => "idle");
const start = vi.fn();
const queue = vi.fn();

const account = {
  taskRuns: {
    onWaiting: (next: (spaceId: string) => void) => {
      listener = next;
      return () => (listener = null);
    },
    organizations: () => ["org-1"],
    waiting: async () => waiting,
    claim,
    noFolder,
    finished,
    failed,
  },
  spaces: { projects: async () => paired },
};

const item = (runId: string, column = "Review", taskId = "task-1"): WaitingTaskRun =>
  ({
    run: { id: runId, columnId: `col-${column}`, state: "waiting", runner: { userId: "me", name: "Dana Lee" }, requestedAt: 1 },
    task: { id: taskId, projectId: "cloud-project", title: "Fix the header", spec: "The header wraps on phones." },
    column: {
      id: `col-${column}`,
      name: column,
      job: { prompt: "Review the change.", choice: { agent: "codex", model: "gpt-6-astra", effort: "high", claudeAccountId: "someone-else" } },
      nextColumnName: "Done",
    },
    fromColumnName: "Build",
  }) as unknown as WaitingTaskRun;

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "openorc-team-runs-"));
  db = Db.open(path.join(folder, "data.sqlite"));
  localId = projects.insert(db, { name: "studio", rootPath: folder, defaultBranch: "main", gitRemote: null, settings: {} }).id;
  paired = [{ localProjectId: localId, hostedProjectId: "cloud-project" } as SpaceProject];
  waiting = [];
  listener = null;
  start.mockImplementation(async (input: { title: string }) => ({
    thread: threads.insert(db, { projectId: localId, title: input.title, agent: "codex", model: null, mode: "act", permissionMode: "trusted" }),
    run: null,
  }));
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
  vi.clearAllMocks();
  activity.mockImplementation(() => "idle");
});

const runner = (staysResolved = () => false) =>
  new TeamColumnRuns({
    db,
    account: () => account as never,
    threads: { start, queueAutomatic: queue, staysResolved } as never,
    activity,
    log: { info: () => {}, warn: () => {}, error: () => {} } as never,
  });

it("claims a run waiting for this person and starts its column's agent in the project's folder here, told the task and where it goes next", async () => {
  waiting = [item("run-1")];
  await runner().check("org-1");
  expect(claim).toHaveBeenCalledWith("org-1", "run-1");
  const input = start.mock.calls[0]![0] as { projectId: string; agent: string; model: string; claudeAccountId?: string; title: string; prompt: string };
  expect(input).toMatchObject({ projectId: localId, agent: "codex", model: "gpt-6-astra", title: "Review · Fix the header", mode: "act" });
  // The account the column names is its writer's; here it runs on this person's own.
  expect(input.claudeAccountId).toBeUndefined();
  expect(input.prompt).toContain("Review the change.");
  expect(input.prompt).toContain('team task "Fix the header" (id task-1)');
  expect(input.prompt).toContain('which it came to from "Build"');
  expect(input.prompt).toContain("The header wraps on phones.");
  expect(input.prompt).toContain('move it to the "Done" column with task_update');
});

it("continues the thread that worked the task in that column when the card comes back", async () => {
  waiting = [item("run-1")];
  const team = runner();
  await team.check("org-1");
  waiting = [item("run-2")];
  await team.check("org-1");
  expect(start).toHaveBeenCalledTimes(1);
  expect(queue).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/^This task is back in the "Review" column\./));
});

it("starts a new thread when the one that worked the task there stays resolved, as its project keeps resolved threads resolved", async () => {
  waiting = [item("run-1")];
  await runner().check("org-1");
  waiting = [item("run-2")];
  await runner(() => true).check("org-1");
  expect(start).toHaveBeenCalledTimes(2);
  expect(queue).not.toHaveBeenCalled();
});

it("says this computer has no folder for the project, and claims nothing", async () => {
  paired = [];
  waiting = [item("run-1")];
  await runner().check("org-1");
  expect(noFolder).toHaveBeenCalledWith("org-1", "run-1");
  expect(claim).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("starts nothing for a run another of the person's computers took first", async () => {
  claim.mockResolvedValueOnce(false);
  waiting = [item("run-1")];
  await runner().check("org-1");
  expect(start).not.toHaveBeenCalled();
});

it("looks in each organization as it starts, and again whenever told runs may be waiting", async () => {
  const team = runner();
  waiting = [item("run-1")];
  team.start();
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  waiting = [item("run-2", "Build", "task-2")];
  listener?.("org-1");
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  team.stop();
  expect(listener).toBeNull();
});

const startedThread = async () => ((await start.mock.results[0]!.value) as { thread: { id: string } }).thread.id;

it("tells the server once when a column agent's turn ends, also for a card that came back", async () => {
  waiting = [item("run-1")];
  const team = runner();
  await team.check("org-1");
  const threadId = await startedThread();
  team.finished(threadId);
  team.finished(threadId);
  team.finished("a-thread-of-its-own");
  await vi.waitFor(() => expect(teamTaskThreads.ofThread(db, threadId)?.runId).toBeNull());
  team.finished(threadId);
  expect(finished.mock.calls).toEqual([["org-1", "run-1"]]);
  waiting = [item("run-2")];
  await team.check("org-1");
  team.finished(threadId);
  expect(finished.mock.calls).toEqual([
    ["org-1", "run-1"],
    ["org-1", "run-2"],
  ]);
});

it("says nothing at a turn's end while the agent goes on: with background work, or a message waiting to start its next turn", async () => {
  waiting = [item("run-1")];
  const team = runner();
  await team.check("org-1");
  const threadId = await startedThread();
  activity.mockImplementation(() => "running");
  team.finished(threadId);
  activity.mockImplementation(() => "idle");
  const message = threadQueue.enqueue(db, { threadId, text: "This task is back.", attachments: [], requestKey: "back" });
  team.finished(threadId);
  expect(finished).not.toHaveBeenCalled();
  threadQueue.update(db, message.id, "delivered");
  team.finished(threadId);
  expect(finished.mock.calls).toEqual([["org-1", "run-1"]]);
});

it("keeps a run the server could not be told of, and tells it on the next look", async () => {
  waiting = [item("run-1")];
  const team = runner();
  await team.check("org-1");
  const threadId = await startedThread();
  waiting = [];
  finished.mockRejectedValueOnce(new Error("OpenOrc Cloud can't be reached."));
  team.finished(threadId);
  await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
  expect(teamTaskThreads.ofThread(db, threadId)?.runId).toBe("run-1");
  await team.check("org-1");
  await vi.waitFor(() => expect(teamTaskThreads.ofThread(db, threadId)?.runId).toBeNull());
  expect(finished.mock.calls).toEqual([
    ["org-1", "run-1"],
    ["org-1", "run-1"],
  ]);
});

it("tells on a look the end of a run whose turn was cut off, as by the app quitting, and leaves one still at work", async () => {
  waiting = [item("run-1"), item("run-2", "Build", "task-2")];
  await runner().check("org-1");
  const [cutOff, atWork] = await Promise.all(start.mock.results.map(async (result) => ((await result.value) as { thread: { id: string } }).thread.id));
  waiting = [];
  activity.mockImplementation((threadId) => (threadId === atWork ? "running" : "idle"));
  // The app starts again: nothing told the first thread's run had ended.
  await runner().check("org-1");
  await vi.waitFor(() => expect(teamTaskThreads.ofThread(db, cutOff!)?.runId).toBeNull());
  expect(finished.mock.calls).toEqual([["org-1", "run-1"]]);
  expect(teamTaskThreads.ofThread(db, atWork!)?.runId).toBe("run-2");
});

it("says a run it took failed, with why, when its agent does not start, and goes on to the next", async () => {
  start.mockRejectedValueOnce(new Error("Codex is turned off."));
  waiting = [item("run-1"), item("run-2", "Build", "task-2")];
  await runner().check("org-1");
  expect(failed.mock.calls).toEqual([["org-1", "run-1", "Codex is turned off."]]);
  expect(start).toHaveBeenCalledTimes(2);
});

it("says a run failed when the card came back and its thread could not be told, and keeps no run on the thread", async () => {
  waiting = [item("run-1")];
  const team = runner();
  await team.check("org-1");
  const threadId = await startedThread();
  team.finished(threadId);
  await vi.waitFor(() => expect(teamTaskThreads.ofThread(db, threadId)?.runId).toBeNull());
  queue.mockImplementationOnce(() => {
    throw new Error("OpenOrc is closing.");
  });
  waiting = [item("run-2")];
  await team.check("org-1");
  expect(failed.mock.calls).toEqual([["org-1", "run-2", "OpenOrc is closing."]]);
  expect(teamTaskThreads.ofThread(db, threadId)?.runId).toBeNull();
});
