import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Db, projects, runs, taskEvents, tasks, threads } from "@openorc/db";
import { TaskReports } from "./task-reports.js";

let db: Db;
let projectId: string;
const queue = vi.fn(() => []);
const reports = () =>
  new TaskReports(
    db,
    { queue },
    () => {},
    () => {},
  );

beforeEach(() => {
  db = Db.memory();
  projectId = projects.insert(db, { name: "fixture", rootPath: "/tmp/task-reports", gitRemote: null, defaultBranch: "main", settings: {} }).id;
  queue.mockClear();
});
afterEach(() => db.close());

/** A task whose agent asked the person a question from its own thread. */
function asked() {
  const task = tasks.insert(db, { projectId, title: "Plan first", spec: null, priority: "none", labels: [], workspaceMode: "current", baseRef: null, parentTaskId: null });
  const thread = threads.insert(db, { projectId, title: "Builder", agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  const run = runs.insert(db, { id: `run-${thread.id}`, taskId: null, threadId: thread.id, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  const eventId = reports().post(task.id, run.id, { message: "Here is the plan.", replies: ["Approve the plan"] });
  return { task, thread, eventId };
}

it("asks nothing for an archived task", () => {
  const { task } = asked();
  expect(taskEvents.asking(db).get(task.id)).toBe("Here is the plan.");
  tasks.update(db, task.id, { status: "archived" });
  expect(taskEvents.asking(db).has(task.id)).toBe(false);
});

it("asks nothing once the thread that asked is deleted, and a reply then closes the question", () => {
  const { task, thread, eventId } = asked();
  threads.delete(db, thread.id);
  expect(taskEvents.asking(db).has(task.id)).toBe(false);
  reports().answer(task.id, eventId, "Approve the plan");
  expect(queue).not.toHaveBeenCalled();
  expect(taskEvents.get(db, eventId)).toMatchObject({ answer: { reply: "Approve the plan" } });
});

it("sends a reply to the thread that asked while it exists", () => {
  const { task, thread, eventId } = asked();
  reports().answer(task.id, eventId, "Approve the plan");
  expect(queue).toHaveBeenCalledWith(thread.id, "Approve the plan");
  expect(taskEvents.asking(db).has(task.id)).toBe(false);
});
