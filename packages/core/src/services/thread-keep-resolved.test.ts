import { Db, projects, runs as runRepo, taskThreads, tasks, threadQueue, threads } from "@openorc/db";
import { resolvedBefore, type Project, type ProjectSettings, type Run, type Thread } from "@openorc/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OpenOrc } from "../openorc.js";
import { SubagentService } from "./subagents.js";
import { TaskAgents } from "./task-agents.js";
import { TeamTaskAnswers } from "./team-task-answers.js";
import { staysResolved } from "./thread-keep-resolved.js";

let dataDir: string;
let core: OpenOrc;

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "openorc-keep-resolved-"));
  core = await OpenOrc.create({ dataDir, ephemeral: true, transport: { push: () => {} } });
});

afterAll(async () => {
  await core.close();
  await rm(dataDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A minute before Resolved starts: what the sidebar files there by age. */
const quietAt = () => resolvedBefore(Date.now()) - 60_000;

function project(settings: Partial<ProjectSettings>, db: Db = core.db): Project {
  return projects.insert(db, { name: "Kept", rootPath: path.join(os.tmpdir(), `keep-resolved-${Math.random()}`), gitRemote: null, defaultBranch: "main", settings });
}

function thread(owner: Project, title: string, { quiet = false, db = core.db }: { quiet?: boolean; db?: Db } = {}): Thread {
  const row = threads.insert(db, { projectId: owner.id, title, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  if (quiet) db.stmt("UPDATE threads SET last_activity_at = ?, seen_at = ? WHERE id = ?").run(quietAt(), quietAt(), row.id);
  return threads.get(db, row.id)!;
}

const under = (child: Thread, parent: Thread, parentRelation: "started" | "subagent" = "started") => threads.update(core.db, child.id, { parentThreadId: parent.id, parentRelation });
const archivedAt = (id: string) => threads.get(core.db, id)?.archivedAt ?? null;
const resolve = (id: string) => core.threads.update(id, { archived: true });

/** A resting conversation whose next turn would start through continueThread, without starting an agent. */
function idle(t: Thread) {
  const run = runRepo.insert(core.db, { id: `run-${t.id}`, taskId: null, threadId: t.id, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  vi.spyOn(core.runs, "threadActivity").mockReturnValue("idle");
  return { run, resume: vi.spyOn(core.threads, "continueThread").mockResolvedValue(run) };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("a project that keeps resolved threads resolved", () => {
  it("changes nothing in a project that does not ask for it", async () => {
    const own = project({});
    const put = thread(own, "Put there");
    const { resume } = idle(put);
    resolve(put.id);
    core.threads.queueAutomatic(put.id, "A pull request changed");
    expect(archivedAt(put.id)).toBeNull();
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));

    const quiet = thread(own, "Quiet", { quiet: true });
    expect(core.threads.staysResolved(quiet.id)).toBe(false);
    expect(archivedAt(quiet.id)).toBeNull();
  });

  it("holds OpenOrc's own message in a thread put in Resolved, and delivers it once the person reopens the thread", async () => {
    const t = thread(project({ keepResolved: true }), "Put there");
    const { resume } = idle(t);
    resolve(t.id);
    core.threads.queueAutomatic(t.id, "A pull request changed");
    await settle();
    expect(archivedAt(t.id)).not.toBeNull();
    expect(threadQueue.list(core.db, t.id).map((message) => [message.text, message.state])).toEqual([["A pull request changed", "pending"]]);
    expect(resume).not.toHaveBeenCalled();

    core.threads.update(t.id, { archived: false });
    await vi.waitFor(() => expect(core.threads.get(t.id)?.queued).toEqual([]));
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("holds every teammate's answer to a quiet thread, not only the one that put it in Resolved", async () => {
    const t = thread(project({ keepResolved: true }), "Asked the team", { quiet: true });
    const { resume } = idle(t);
    const delivered: string[] = [];
    const waiting = ["Yes", "Also add a test"].map((reply, i) => ({ reportId: `report-${i}`, taskId: "task", threadId: t.id, reply, by: { userId: "dana", name: "Dana Lee" } }));
    const account = { taskAnswers: { waiting: async () => waiting, delivered: async (_space: string, id: string) => void delivered.push(id), onWaiting: () => () => {}, organizations: () => [] } };
    await new TeamTaskAnswers({ db: core.db, account: () => account as never, threads: core.threads, log: { info() {}, warn() {}, error() {} } as never }).check("space");
    await settle();
    expect(archivedAt(t.id)).not.toBeNull();
    expect(threadQueue.list(core.db, t.id).map((message) => [message.text, message.state])).toEqual([
      ["Yes", "pending"],
      ["Also add a test", "pending"],
    ]);
    expect(delivered).toEqual(["report-0", "report-1"]);
    expect(resume).not.toHaveBeenCalled();
  });

  it("sends what waited in a thread started under a conversation once the person reopens the conversation", async () => {
    const own = project({ keepResolved: true });
    const root = thread(own, "Conversation", { quiet: true });
    const child = under(thread(own, "Its pull request", { quiet: true }), root);
    const { resume } = idle(child);
    core.threads.queueAutomatic(child.id, "The checks failed");
    await settle();
    expect([archivedAt(root.id), archivedAt(child.id)]).toEqual([expect.any(Number), expect.any(Number)]);
    expect(resume).not.toHaveBeenCalled();

    core.threads.update(root.id, { archived: false });
    await vi.waitFor(() => expect(core.threads.get(child.id)?.queued).toEqual([]));
    expect(archivedAt(child.id)).toBeNull();
    expect(resume.mock.calls.map(([id]) => id)).toEqual([child.id]);
  });

  it("brings a thread back for a message the person writes, queued or sent", () => {
    const own = project({ keepResolved: true });
    const queued = thread(own, "Queued");
    idle(queued);
    resolve(queued.id);
    core.threads.queue(queued.id, "One more thing");
    expect(archivedAt(queued.id)).toBeNull();

    const sent = thread(own, "Sent");
    resolve(sent.id);
    core.threads.reopenForMessage(sent.id);
    expect(archivedAt(sent.id)).toBeNull();
  });

  it("puts a thread quiet since before yesterday in Resolved before OpenOrc's message lands, so it stays there", async () => {
    const t = thread(project({ keepResolved: true }), "Quiet", { quiet: true });
    const { resume } = idle(t);
    core.threads.queueAutomatic(t.id, "The checks failed");
    await settle();
    expect(archivedAt(t.id)).not.toBeNull();
    expect(threadQueue.list(core.db, t.id).map((message) => message.state)).toEqual(["pending"]);
    expect(resume).not.toHaveBeenCalled();
  });

  it("leaves a quiet thread out when it is pinned, snoozed, waiting on the person, or worked on under it, or when age resolves nothing", () => {
    const own = project({ keepResolved: true });
    const pinned = thread(own, "Pinned", { quiet: true });
    core.threads.update(pinned.id, { pinned: true });
    const snoozed = thread(own, "Snoozed", { quiet: true });
    core.threads.update(snoozed.id, { snoozedUntil: Date.now() + 60_000 });
    const asking = thread(own, "Asking", { quiet: true });
    const helper = under(thread(own, "Its helper", { quiet: true }), asking, "subagent");
    vi.spyOn(core.runs, "pending").mockReturnValue([{ runId: "run", taskId: null, threadId: helper.id, approvalId: "approval", detail: "" }]);
    const busy = thread(own, "Busy under it", { quiet: true });
    under(thread(own, "Started under it"), busy);
    const unkept = thread(project({ keepResolved: true, autoResolve: false }), "Age resolves nothing", { quiet: true });
    for (const t of [pinned, snoozed, asking, busy, unkept]) {
      expect(core.threads.staysResolved(t.id)).toBe(false);
      expect(archivedAt(t.id)).toBeNull();
    }
  });

  it("files a quiet tree by its root: a thread under it that was resolved on its own and worked on since does not keep it out", () => {
    const own = project({ keepResolved: true });
    const root = thread(own, "Root", { quiet: true });
    const child = under(thread(own, "Started under it", { quiet: true }), root);
    const apart = under(thread(own, "Resolved on its own"), root);
    resolve(apart.id);
    expect(core.threads.staysResolved(child.id)).toBe(true);
    expect([archivedAt(root.id), archivedAt(child.id)]).toEqual([expect.any(Number), expect.any(Number)]);
  });

  it("files a quiet tree by its age without a thread at work or waiting on the person started under one resolved on its own", () => {
    const own = project({ keepResolved: true });
    const tree = (title: string, { quiet }: { quiet: boolean }) => {
      const root = thread(own, title, { quiet: true });
      const child = under(thread(own, `${title}: started under it`, { quiet: true }), root);
      const apart = under(thread(own, `${title}: resolved on its own`, { quiet: true }), root);
      resolve(apart.id);
      // Started under it after it went, so the list shows it on its own, apart from the root's tree.
      const below = under(thread(own, `${title}: started under that`, { quiet }), apart);
      return { root, child, apart: [apart.id, archivedAt(apart.id)] as const, below };
    };
    const asking = tree("Asking", { quiet: true });
    vi.spyOn(core.runs, "pending").mockReturnValue([{ runId: "run", taskId: null, threadId: asking.below.id, approvalId: "approval", detail: "" }]);
    const working = tree("Working", { quiet: false });
    for (const { root, child, apart, below } of [asking, working]) {
      expect(core.threads.staysResolved(child.id)).toBe(true);
      expect([root, child].map((t) => archivedAt(t.id))).toEqual([expect.any(Number), expect.any(Number)]);
      expect([archivedAt(apart[0]), archivedAt(below.id)]).toEqual([apart[1], null]);
    }
  });

  it("refuses an agent's message to a quiet thread rather than bringing it back, and delivers one the person relays", async () => {
    const own = project({ keepResolved: true });
    const from = thread(own, "Sender");
    const quiet = thread(own, "Quiet", { quiet: true });
    await expect(core.threads.send(quiet.id, "Can you check this?", from)).rejects.toThrow("the thread is resolved");
    expect(archivedAt(quiet.id)).not.toBeNull();

    const relayed = thread(own, "Relayed", { quiet: true });
    const { resume } = idle(relayed);
    await core.threads.send(relayed.id, "From the other thread", from, { origin: "person" });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(archivedAt(relayed.id)).toBeNull();
  });

  it("reports a finished task to a quiet creator thread without bringing it back or starting a turn", async () => {
    const own = project({ keepResolved: true });
    const creator = thread(own, "Creator", { quiet: true });
    const { run, resume } = idle(creator);
    const task = tasks.insert(core.db, {
      projectId: own.id,
      title: "Ship it",
      spec: null,
      priority: "none",
      labels: [],
      workspaceMode: "current",
      baseRef: null,
      parentTaskId: null,
      threadId: creator.id,
    });
    const send = vi.spyOn(core.runs, "send").mockResolvedValue();
    await core.threads.onTaskRunFinished({ ...run, state: "success", resultText: "Done." } as Run, task);
    expect(archivedAt(creator.id)).not.toBeNull();
    expect([resume, send].map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
  });

  it("gives an automation's or a column's work a new thread when the one it worked in is quiet, as with one put in Resolved", () => {
    const agents = new TaskAgents(core.db, dataDir, core.threads);
    const worked = (settings: Partial<ProjectSettings>) => {
      const own = project(settings);
      const t = thread(own, "Review", { quiet: true });
      const task = tasks.insert(core.db, {
        projectId: own.id,
        title: "Ship it",
        spec: null,
        priority: "none",
        labels: [],
        workspaceMode: "current",
        baseRef: null,
        parentTaskId: null,
        threadId: null,
      });
      taskThreads.link(core.db, { taskId: task.id, threadId: t.id, label: "Review" });
      return { t, found: agents.threadOf(task.id, "Review") };
    };
    const kept = worked({ keepResolved: true });
    expect(kept.found).toBeNull();
    expect(archivedAt(kept.t.id)).not.toBeNull();
    const elsewhere = worked({});
    expect(elsewhere.found?.id).toBe(elsewhere.t.id);
  });

  it("refuses an Orcling's start in a task's resolved thread, where the person's own start brings the thread back", async () => {
    const own = project({ keepResolved: true });
    const t = thread(own, "Task thread");
    const { resume } = idle(t);
    const task = tasks.insert(core.db, { projectId: own.id, title: "Ship it", spec: null, priority: "none", labels: [], workspaceMode: "current", baseRef: null, parentTaskId: null, threadId: null });
    tasks.update(core.db, task.id, { executionThreadId: t.id });
    resolve(t.id);
    await expect(core.threads.startTaskInThread(task.id, undefined, [], undefined, { origin: "automatic" })).rejects.toThrow(/keeps resolved threads resolved/);
    expect(archivedAt(t.id)).not.toBeNull();
    expect(resume).not.toHaveBeenCalled();

    await core.threads.startTaskInThread(task.id);
    expect(archivedAt(t.id)).toBeNull();
    expect(resume).toHaveBeenCalledTimes(1);
  });
});

describe("a helper's work", () => {
  function conversation(settings: Partial<ProjectSettings>) {
    const db = Db.memory();
    const parent = thread(project(settings, db), "Parent", { db });
    const host = runRepo.insert(db, { id: "host", taskId: null, threadId: parent.id, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
    const service = new SubagentService({ db, emit: () => {}, invalidate: () => {}, handle: () => undefined, flush: () => {}, pending: () => [] });
    const event = { runId: host.id, subagentId: "helper" };
    service.route({ run: host, thread: parent }, { type: "subagent.started", ...event, ts: Date.now(), title: "Explore", prompt: "Look around" });
    // Days pass with the helper still out.
    db.stmt("UPDATE threads SET last_activity_at = ?, seen_at = ?").run(quietAt(), quietAt());
    service.route({ run: host, thread: threads.get(db, parent.id)! }, { type: "subagent.updated", ...event, ts: Date.now(), status: "completed", result: "Found it." });
    return threads.get(db, parent.id)!;
  }

  it("leaves a quiet conversation in Resolved in a project that keeps resolved threads resolved", () => {
    expect(conversation({ keepResolved: true }).archivedAt).not.toBeNull();
  });

  it("brings it back elsewhere, as before", () => {
    const parent = conversation({});
    expect(parent.archivedAt).toBeNull();
    expect(parent.lastActivityAt).toBeGreaterThanOrEqual(resolvedBefore(Date.now()));
  });

  it("is checked without walking the tree while the conversation is recent", () => {
    const db = Db.memory();
    const own = project({ keepResolved: true }, db);
    const recent = thread(own, "Recent", { db });
    const tree = vi.spyOn(threads, "tree");
    expect(staysResolved(db, recent.id, { pending: () => [], invalidate: () => {} })).toBe(false);
    expect(tree).not.toHaveBeenCalled();
  });
});
