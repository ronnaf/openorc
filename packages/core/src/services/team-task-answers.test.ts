import { Db, projects, threads } from "@openorc/db";
import type { WaitingTaskAnswer } from "@openorc/hosted";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamTaskAnswers } from "./team-task-answers.js";

let folder: string;
let db: Db;
let threadId: string;
let waiting: WaitingTaskAnswer[];
const delivered = vi.fn(async (_spaceId: string, _reportId: string) => {});
const queue = vi.fn();
const staysResolved = vi.fn((_id: string) => false);
const account = { taskAnswers: { onWaiting: () => () => {}, organizations: () => ["org-1"], waiting: async () => waiting, delivered } };
const key = (reportId: string) => `team-answer:${reportId}`;

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "openorc-team-answers-"));
  db = Db.open(path.join(folder, "data.sqlite"));
  const projectId = projects.insert(db, { name: "studio", rootPath: folder, defaultBranch: "main", gitRemote: null, settings: {} }).id;
  threadId = threads.insert(db, { projectId, title: "Review", agent: "claude", model: null, mode: "act", permissionMode: "trusted" }).id;
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
  vi.clearAllMocks();
});

const answers = () =>
  new TeamTaskAnswers({ db, account: () => account as never, threads: { queueAutomatic: queue, staysResolved }, log: { info: () => {}, warn: () => {}, error: () => {} } as never });
const answer = (reportId: string, thread: string, reply: string): WaitingTaskAnswer => ({ reportId, taskId: "task-1", threadId: thread, reply, by: { userId: "dana", name: "Dana Lee" } });

it("passes a teammate's answer to the agent's thread here as the reply chosen, once, and says it was delivered", async () => {
  waiting = [answer("report-1", threadId, "Approve the plan"), answer("report-2", "a-deleted-thread", "Try again")];
  await answers().check("org-1");
  expect(queue.mock.calls).toEqual([[threadId, "Approve the plan", key("report-1")]]);
  expect(delivered.mock.calls).toEqual([
    ["org-1", "report-1"],
    ["org-1", "report-2"],
  ]);
});

it("passes an answer to a resolved thread only where its project keeps resolved threads resolved, where it waits for a reopen", async () => {
  threads.resolve(db, threadId, Date.now());
  waiting = [answer("report-1", threadId, "Approve the plan")];
  await answers().check("org-1");
  expect(queue).not.toHaveBeenCalled();

  staysResolved.mockReturnValueOnce(true);
  waiting = [answer("report-2", threadId, "Also add a test")];
  await answers().check("org-1");
  expect(queue.mock.calls).toEqual([[threadId, "Also add a test", key("report-2")]]);
  expect(delivered.mock.calls.map(([, reportId]) => reportId)).toEqual(["report-1", "report-2"]);
});

it("passes on an answer that arrives while it looks once that look ends, with no further notice", async () => {
  let marked!: () => void;
  delivered.mockImplementationOnce(() => new Promise<void>((resolve) => (marked = resolve)));
  waiting = [answer("report-1", threadId, "Approve the plan")];
  const team = answers();
  const first = team.check("org-1");
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));
  waiting = [answer("report-2", threadId, "Also add a test")];
  void team.check("org-1");
  marked();
  await first;
  await vi.waitFor(() => expect(queue.mock.calls.map(([, reply]) => reply)).toEqual(["Approve the plan", "Also add a test"]));
});

it("names an answer the same way each time it is passed, so one that could not be marked delivered is not a second message", async () => {
  delivered.mockRejectedValueOnce(new Error("OpenOrc Cloud can't be reached."));
  waiting = [answer("report-1", threadId, "Approve the plan")];
  const team = answers();
  await team.check("org-1");
  await team.check("org-1");
  expect(queue.mock.calls).toEqual([
    [threadId, "Approve the plan", key("report-1")],
    [threadId, "Approve the plan", key("report-1")],
  ]);
  expect(delivered).toHaveBeenCalledTimes(2);
});
