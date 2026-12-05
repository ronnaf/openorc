import { ClaudeAdapter, claudeConfigDir, RunHandle, type RewindCut } from "@openorc/agents";
import { listEvents, rewinds, threadQueue, threads } from "@openorc/db";
import { commitAll, git } from "@openorc/git";
import { COMPACTING_CONTEXT, defaultOrclingLook, type Project, type RpcResults, type RunSpec, type Thread } from "@openorc/protocol";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { OpenOrc } from "../openorc.js";
import type { Broadcast } from "../transport.js";
import { WorkspaceInUseError } from "./workspace-writers.js";

let root: string;
let dataDir: string;
let core: OpenOrc;
let project: Project;
/** What each Claude process was started with, and its handle, newest last. */
let started: { spec: RunSpec; handle: RunHandle }[];
let cutPoint: MockInstance<ClaudeAdapter["cutPoint"]>;
/** What the core told open windows and phones. */
const pushes: Broadcast[] = [];

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "openorc-rewind-repo-"));
  dataDir = await mkdtemp(path.join(os.tmpdir(), "openorc-rewind-data-"));
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(path.join(root, "notes.txt"), "start\n");
  await commitAll(root, "init");
  core = await OpenOrc.create({ dataDir, ephemeral: true, transport: { push: (push) => pushes.push(push) } });
  project = await core.projects.import(root);
});

afterAll(async () => {
  await core.close();
  await rm(root, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  started = [];
  pushes.length = 0;
  vi.spyOn(ClaudeAdapter.prototype, "start").mockImplementation((spec) => {
    let finish!: (code: number) => void;
    const done = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const handle: RunHandle = new RunHandle(spec.runId, {
      send: async () => {},
      stopCommand: async () => {},
      interrupt() {},
      close() {
        handle.emit("exit", 0);
        finish(0);
      },
      done,
    });
    started.push({ spec, handle });
    return handle;
  });
  cutPoint = vi.spyOn(ClaudeAdapter.prototype, "cutPoint").mockImplementation(async (): Promise<RewindCut> => ({ at: "reply-to-first" }));
});

afterEach(async () => {
  for (const thread of threads.list(core.db, { projectId: project.id, filter: "all" })) {
    const live = core.runs.liveRunForThread(thread.id);
    if (live) await core.runs.closeAndWait(live.id);
  }
  vi.restoreAllMocks();
});

const notes = () => readFile(path.join(root, "notes.txt"), "utf8");
const live = () => started.at(-1)!;

/** The agent's turn: it writes the notes as it goes, then the turn ends and its checkpoint is saved. */
async function turn(thread: Thread, writes: string, session = "original-session") {
  const { spec, handle } = live();
  handle.emit("event", { type: "session.started", runId: spec.runId, ts: Date.now(), agent: "claude", externalSessionId: session, model: "fixture" });
  await writeFile(path.join(root, "notes.txt"), writes);
  handle.emit("event", { type: "message.completed", runId: spec.runId, ts: Date.now(), messageId: `reply-${writes}`, role: "assistant", text: `Wrote ${writes}` });
  handle.emit("event", { type: "turn.completed", runId: spec.runId, ts: Date.now(), turnId: writes, status: "success", durationMs: 1 });
  await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("idle"), { timeout: 10_000 });
}

/** A Claude conversation of two exchanges, each writing the notes. */
async function conversation() {
  const thread = threads.insert(core.db, { projectId: project.id, title: "Notes", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
  const run = await core.threads.continueThread(thread.id, {
    agent: "claude",
    model: undefined,
    effort: undefined,
    attachments: undefined,
    mode: "act",
    permissionMode: "trusted",
    prompt: "First",
    promptMessageId: "m1",
  });
  await turn(thread, "one\n");
  await core.runs.send(run.id, "Second", { messageId: "m2" });
  await turn(thread, "two\n");
  return { thread, run };
}

/** Starts the next run of the conversation, as the composer's next message does. */
async function nextMessage(thread: Thread, prompt: string, messageId: string) {
  await core.threads.continueThread(thread.id, {
    agent: "claude",
    model: undefined,
    effort: undefined,
    attachments: undefined,
    mode: "act",
    permissionMode: "trusted",
    prompt,
    promptMessageId: messageId,
  });
  return live().spec;
}

/** A message still queued when the rewind starts, as one that has not gone out yet. */
const waiting = (threadId: string, text: string, attachments: string[] = []) => threadQueue.enqueue(core.db, { threadId, text, attachments, requestKey: text });

const said = (runId: string) => {
  core.ledger.flush();
  return listEvents(core.db, runId, { kinds: ["message.completed"] }).flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
};

/** What a run's page says, as a window or phone asks for it: as `threadId` shows it, or, from an older phone, as its own thread does. */
async function page(runId: string, threadId?: string) {
  const reply = await core.handle({ type: "rpc", id: 1, method: "events.page", params: { runId, ...(threadId ? { threadId } : {}) } });
  if (reply.type === "rpc.error") throw new Error(reply.message);
  return (reply.result as RpcResults["events.page"]).events.flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
}

/** What a conversation's transcript shows: the pages of each of its runs, asked for as this conversation. */
async function transcript(threadId: string) {
  core.ledger.flush();
  const pages = await Promise.all(core.threads.conversationRuns(threadId).map((run) => page(run.id, threadId)));
  return pages.flat();
}

describe("rewinding a Claude conversation", () => {
  it("puts the files back, cuts the conversation, and returns the message and the queue as one draft", async () => {
    const { thread, run } = await conversation();
    waiting(thread.id, "Also this", ["/tmp/a.png"]);
    waiting(thread.id, "And that");

    const preview = await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" });
    expect(preview).toMatchObject({ message: { text: "Second", attachments: [] }, filesBlocked: null, files: [{ path: "notes.txt", added: 1, removed: 1 }], commands: [] });
    const result = await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" });

    expect(result).toEqual({ draft: { text: "Second\n\nAlso this\n\nAnd that", attachments: ["/tmp/a.png"] } });
    expect(await notes()).toBe("one\n");
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);
    expect(threadQueue.list(core.db, thread.id)).toEqual([]);
    expect(core.runs.liveRunForThread(thread.id)).toBeNull();
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "original-session", messageId: "m2", text: "Second" }));
    expect(core.threads.get(thread.id)?.rewinds).toEqual([{ id: expect.any(String), afterRunId: run.id, branch: "rewound", undoable: true }]);

    expect(await nextMessage(thread, "Second, again", "m3")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
  });

  it("starts a fresh session for the first message, and its files go back to the starting files", async () => {
    await writeFile(path.join(root, "notes.txt"), "start\n");
    const { thread } = await conversation();
    cutPoint.mockResolvedValueOnce({ fresh: true });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "all" })).toEqual({ draft: { text: "First", attachments: [] } });
    expect(await notes()).toBe("start\n");
    expect(core.threads.conversationRuns(thread.id)).toEqual([]);

    const spec = await nextMessage(thread, "Begin again", "m3");
    expect(spec.resumeSessionId).toBeUndefined();
    expect(spec.forkSession).toBeUndefined();
    expect(spec.systemPromptAppendix).not.toContain("Handoff");
  });

  it("goes back to Claude's reply for the user's first message in a conversation another agent started", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Started", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const run = await core.threads.continueThread(thread.id, {
      agent: "claude",
      model: undefined,
      effort: undefined,
      attachments: undefined,
      mode: "act",
      permissionMode: "trusted",
      prompt: "Kickoff from the agent that started this",
      promptRole: "system",
      promptMessageId: "k1",
    });
    await turn(thread, "kicked off\n");
    await core.runs.send(run.id, "First from the user", { messageId: "m1" });
    await turn(thread, "one\n");

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "conversation" });

    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m1" }));
    expect(await nextMessage(thread, "Again", "m2")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
  });

  it("hands what still shows to a fresh session when Claude's session has nothing above the message", async () => {
    const { thread } = await conversation();
    cutPoint.mockResolvedValueOnce({ fresh: true });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const fork = core.threads.fork(thread.id);

    const spec = await nextMessage(thread, "Second, again", "m3");
    expect(spec.resumeSessionId).toBeUndefined();
    expect(spec.systemPromptAppendix).toContain("- First");
    expect(spec.systemPromptAppendix).not.toContain("Second");
    const forked = await nextMessage(fork, "From the fork", "f1");
    expect(forked.resumeSessionId).toBeUndefined();
    expect(forked.systemPromptAppendix).toContain("- First");
  });

  it("leaves the files alone for the conversation only, and the conversation and queue alone for the files only", async () => {
    const { thread, run } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    expect(await notes()).toBe("two\n");
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);

    const other = await conversation();
    waiting(other.thread.id, "Waiting");
    cutPoint.mockClear();
    expect(await core.threads.rewinds.rewind({ id: other.thread.id, messageId: "m2", restore: "files" })).toEqual({ draft: null });
    expect(await notes()).toBe("one\n");
    expect(said(other.run.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    expect(cutPoint).not.toHaveBeenCalled();
    expect(rewinds.list(core.db, other.thread.id)).toEqual([]);
    expect(threadQueue.list(core.db, other.thread.id).map((message) => message.text)).toEqual(["Waiting"]);
  });

  it("changes nothing when Claude's session can't be cut or the files can't go back", async () => {
    const { thread, run } = await conversation();
    waiting(thread.id, "Waiting");
    cutPoint.mockRejectedValueOnce(new Error("Claude's session for this conversation is gone, so it can't go back to this message."));
    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Claude's session for this conversation is gone");
    expect(core.runs.liveRunForThread(thread.id)?.id).toBe(run.id);

    vi.spyOn(core.threads, "restore").mockRejectedValueOnce(new WorkspaceInUseError("Workspace /repo is in use by starting thread t2. Finish or stop that operation before restoring thread t1."));
    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow(
      "Another conversation is working in this folder. Rewind once it finishes, or rewind the conversation only.",
    );
    vi.spyOn(core.threads, "restore").mockRejectedValueOnce(new Error("Git no longer has this checkpoint's files."));
    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Git no longer has this checkpoint's files.");

    expect(await notes()).toBe("two\n");
    expect(said(run.id)).toHaveLength(4);
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
    expect(threadQueue.list(core.db, thread.id).map((message) => message.text)).toEqual(["Waiting"]);
  });

  it("greys out the files for a message sent while a turn was running", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Steered", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const run = await core.threads.continueThread(thread.id, {
      agent: "claude",
      model: undefined,
      effort: undefined,
      attachments: undefined,
      mode: "act",
      permissionMode: "trusted",
      prompt: "Slow work",
      promptMessageId: "m1",
    });
    await core.runs.send(run.id, "Also this", { messageId: "m2" });
    await turn(thread, "steered\n");

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" })).toMatchObject({
      files: [],
      filesBlocked: "There's no checkpoint from just before this message.",
    });
    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("There's no checkpoint from just before this message.");
  });

  it("greys out the files for a message that arrived after the agent had started its turn", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Steered late", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const run = await core.threads.continueThread(thread.id, {
      agent: "claude",
      model: undefined,
      effort: undefined,
      attachments: undefined,
      mode: "act",
      permissionMode: "trusted",
      prompt: "Slow work",
      promptMessageId: "m1",
    });
    const { spec, handle } = live();
    // As Claude Code does: a turn that ends at once, then the turn that does the work, which the message joins.
    for (const type of ["turn.started", "turn.completed", "turn.started"] as const)
      handle.emit(
        "event",
        type === "turn.started" ? { type, runId: spec.runId, ts: Date.now(), turnId: "t" } : { type, runId: spec.runId, ts: Date.now(), turnId: "t", status: "success", durationMs: 1 },
      );
    await core.runs.send(run.id, "Also this", { messageId: "m2" });
    await turn(thread, "steered\n");

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" })).toMatchObject({ filesBlocked: "There's no checkpoint from just before this message." });
  });

  it("puts the files back to before a message whose turn never finished, not to what later turns saved", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await writeFile(path.join(root, "notes.txt"), "three\n");
    // Claude's process ends before its turn does.
    await core.runs.closeAndWait(run.id);
    await nextMessage(thread, "Fourth", "m4");
    await turn(thread, "four\n");

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "files" });

    expect(await notes()).toBe("two\n");
  });

  it("turns Rewind off for messages Claude compacted past, but still starts afresh from the first message", async () => {
    const { thread, run } = await conversation();
    const { spec, handle } = live();
    handle.emit("event", { type: "activity.updated", runId: spec.runId, ts: Date.now(), activityId: "compaction-1", label: COMPACTING_CONTEXT, status: "success" });

    // Read at once, as the window does when the compaction's turn ends, before the ledger has written it.
    expect(core.threads.rewinds.blocked({ id: thread.id })).toEqual({ messageIds: ["m2"] });
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");
    expect(core.threads.rewinds.blocked({ id: thread.id })).toEqual({ messageIds: ["m2"] });
    cutPoint.mockClear();
    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "conversation" })).toEqual({ draft: { text: "First", attachments: [] } });
    expect(cutPoint).not.toHaveBeenCalled();
    expect((await nextMessage(thread, "Begin again", "m4")).resumeSessionId).toBeUndefined();
  });

  it("forks a rewound conversation from the branch it shows, before and after an undo", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const cut = core.threads.fork(thread.id);
    expect(await nextMessage(cut, "From the cut", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });

    await nextMessage(thread, "On the rewound branch", "m3");
    await turn(thread, "three\n", "fork-session");
    const replied = core.threads.fork(thread.id);
    const branch = await nextMessage(replied, "From the reply", "f3");
    expect(branch).toMatchObject({ resumeSessionId: "fork-session", forkSession: true });
    expect(branch.resumeSessionAt).toBeUndefined();

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });
    const undone = core.threads.fork(thread.id);
    const spec = await nextMessage(undone, "From the original", "f2");
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
  });

  it("keeps a fork on what its parent showed when it was made, after the parent rewinds", async () => {
    const { thread, run } = await conversation();
    const third = await nextMessage(thread, "Third", "m3");
    await turn(thread, "three\n");
    const fork = core.threads.fork(thread.id);

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "conversation" });
    await nextMessage(thread, "Elsewhere", "m4");
    await turn(thread, "elsewhere\n", "rewound-session");

    expect(core.threads.conversationRuns(fork.id).map((r) => r.id)).toEqual([run.id, third.runId]);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third", "Wrote three\n"]);
    const spec = await nextMessage(fork, "From the fork", "f1");
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
  });

  it("keeps a fork made after an undo on the branch it showed, after the parent redoes", async () => {
    const { thread, run } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await nextMessage(thread, "hi", "m3");
    await turn(thread, "hi\n", "fork-session");
    const rewind = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    const fork = core.threads.fork(thread.id);

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });

    expect(core.threads.conversationRuns(fork.id).map((r) => r.id)).toEqual([run.id]);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
  });

  it("keeps a fork's transcript after its parent rewinds inside the run the fork was made at, and an older phone sees the parent's", async () => {
    const { thread, run } = await conversation();
    const fork = core.threads.fork(thread.id);

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    expect(await transcript(thread.id)).toEqual(["First", "Wrote one\n"]);
    // An older phone asks for the run alone, and gets it as its own thread shows it, as it did before forks kept their view.
    expect(await page(run.id)).toEqual(["First", "Wrote one\n"]);
    const spec = await nextMessage(fork, "From the fork", "f1");
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
  });

  it("keeps a fork made on a rewound branch without what the parent's undo brings back", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const fork = core.threads.fork(thread.id);

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });

    expect(await transcript(thread.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n"]);
  });

  it("keeps a fork without what its parent says later in the run the fork was made at, and cuts its Claude there too", async () => {
    const { thread, run } = await conversation();
    const fork = core.threads.fork(thread.id);

    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    cutPoint.mockClear();
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "original-session", messageId: "m3", text: "Third" }));
  });

  it("keeps a fork made before forks kept their view on its parent's turns as they were, whatever the parent does next", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Older", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const first = await nextMessage(thread, "ALPHA", "m1");
    await turn(thread, "alpha\n");
    const second = await nextMessage(thread, "BRAVO", "m2");
    await turn(thread, "bravo\n");
    const fork = core.threads.fork(thread.id);
    // As a fork made before this change: no view of its own, made a moment before the parent went on.
    core.db.stmt("DELETE FROM thread_fork_views WHERE thread_id = ?").run(fork.id);
    core.db.stmt("UPDATE threads SET created_at = created_at - 1 WHERE id = ?").run(fork.id);

    await core.runs.send(second.runId, "CHARLIE", { messageId: "m3" });
    await turn(thread, "charlie\n");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await nextMessage(thread, "DELTA", "m4");
    await turn(thread, "delta\n", "delta-session");

    expect(core.threads.conversationRuns(fork.id).map((r) => r.id)).toEqual([first.runId, second.runId]);
    expect(await transcript(fork.id)).toEqual(["ALPHA", "Wrote alpha\n", "BRAVO", "Wrote bravo\n"]);
  });

  it("marks a fork rewound to its own first message below the turns it carries from its parent", async () => {
    const { thread, run } = await conversation();
    const fork = core.threads.fork(thread.id);
    await nextMessage(fork, "From the fork", "f1");
    await turn(fork, "forked\n", "forked-session");

    await core.threads.rewinds.rewind({ id: fork.id, messageId: "f1", restore: "conversation" });

    expect(core.threads.get(fork.id)?.rewinds).toEqual([{ id: expect.any(String), afterRunId: run.id, branch: "rewound", undoable: true }]);
  });

  it("carries the session a rewind goes back to into the account the conversation, or its fork, moved to", async () => {
    const [work, personal, client] = ["Work", "Personal", "Client"].map((name) => core.claudeAccounts.add(name).id) as [string, string, string];
    const folder = (id: string) => claudeConfigDir(undefined, core.claudeAccounts.environment(core.environment.current(), id).env);
    const copied = (id: string) => readFile(path.join(folder(id), "projects", "-fixture", "original-session.jsonl"), "utf8");
    const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
    const thread = threads.insert(core.db, { projectId: project.id, title: "Accounts", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: work });
    const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "First", promptMessageId: "m1" });
    await turn(thread, "one\n");
    await core.runs.send(run.id, "Second", { messageId: "m2" });
    await turn(thread, "two\n");
    await mkdir(path.join(folder(work), "projects", "-fixture"), { recursive: true });
    await writeFile(path.join(folder(work), "projects", "-fixture", "original-session.jsonl"), '{"type":"user"}\n');
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ folder: folder(work) }));
    const fork = core.threads.fork(thread.id);

    await core.threads.continueThread(thread.id, { ...settings, prompt: "Second, again", promptMessageId: "m3", claudeAccountId: personal });
    expect(live().spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    expect(await copied(personal)).toBe('{"type":"user"}\n');

    await core.threads.continueThread(fork.id, { ...settings, prompt: "From the fork", promptMessageId: "f1", claudeAccountId: client });
    expect(live().spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    expect(await copied(client)).toBe('{"type":"user"}\n');
  });

  it("carries on a rewound branch's own session, not the cut, once the conversation moved to another account", async () => {
    const [work, personal] = ["Work", "Personal"].map((name) => core.claudeAccounts.add(name).id) as [string, string];
    const folder = (id: string) => claudeConfigDir(undefined, core.claudeAccounts.environment(core.environment.current(), id).env);
    const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
    const thread = threads.insert(core.db, { projectId: project.id, title: "Moved", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: work });
    const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "First", promptMessageId: "m1" });
    await turn(thread, "one\n");
    await core.runs.send(run.id, "Second", { messageId: "m2" });
    await turn(thread, "two\n");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await nextMessage(thread, "On the rewound branch", "m3");
    await turn(thread, "three\n", "rewound-session");
    await mkdir(path.join(folder(work), "projects", "-fixture"), { recursive: true });
    await writeFile(path.join(folder(work), "projects", "-fixture", "rewound-session.jsonl"), '{"type":"user"}\n');

    await core.threads.continueThread(thread.id, { ...settings, prompt: "Carry on", promptMessageId: "m4", claudeAccountId: personal });

    expect(live().spec).toMatchObject({ resumeSessionId: "rewound-session", forkSession: true });
    expect(live().spec.resumeSessionAt).toBeUndefined();
  });

  it("records one rewind when the same rewind is asked for twice at once, as a double click does", async () => {
    const { thread } = await conversation();
    const both = await Promise.allSettled([
      core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" }),
      core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" }),
    ]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(rewinds.list(core.db, thread.id)).toHaveLength(1);
  });

  it("refuses, and leaves alone, a message that starts a turn while the rewind reads Claude's session", async () => {
    const { thread, run } = await conversation();
    cutPoint.mockImplementationOnce(async () => {
      await core.runs.send(run.id, "Arrived meanwhile", { messageId: "late" });
      return { at: "reply-to-first" };
    });

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Wait for Claude to finish before rewinding.");

    expect(core.runs.liveRunForThread(thread.id)?.id).toBe(run.id);
    expect(core.runs.threadActivity(thread.id)).toBe("running");
    expect(said(run.id)).toContain("Arrived meanwhile");
    expect(await notes()).toBe("two\n");
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("refuses, and leaves showing, a message answered while the rewind reads Claude's session", async () => {
    const { thread, run } = await conversation();
    cutPoint.mockImplementationOnce(async () => {
      await core.runs.send(run.id, "Arrived meanwhile", { messageId: "late" });
      await turn(thread, "meanwhile\n");
      return { at: "reply-to-first" };
    });

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).rejects.toThrow("Wait for Claude to finish before rewinding.");

    expect(said(run.id)).toContain("Arrived meanwhile");
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("refuses an undo when a message arrives while it closes Claude", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const rewound = await nextMessage(thread, "hi", "m3");
    await turn(thread, "hi\n", "fork-session");
    const close = core.runs.closeAndWait.bind(core.runs);
    let late = "";
    vi.spyOn(core.runs, "closeAndWait").mockImplementationOnce(async (runId) => {
      await close(runId);
      late = (await nextMessage(thread, "Arrived meanwhile", "late")).runId;
    });

    await expect(core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" })).rejects.toThrow("Wait for Claude to finish before switching back.");

    expect(said(late)).toEqual(["Arrived meanwhile"]);
    expect(rewinds.latest(core.db, thread.id)?.branch).toBe("rewound");
    expect(core.threads.conversationRuns(thread.id).map((r) => r.id)).toContain(rewound.runId);
  });

  it("refuses while Claude works, and leaves its turn running", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "Third", { messageId: "m3" });

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).rejects.toThrow("Wait for Claude to finish before rewinding.");
    expect(core.runs.liveRunForThread(thread.id)?.id).toBe(run.id);
  });

  it("stops the commands Claude left running before it rewinds", async () => {
    const { thread } = await conversation();
    const { spec, handle } = live();
    handle.emit("event", { type: "background.updated", runId: spec.runId, ts: Date.now(), running: 0, commands: [{ id: "dev", description: "npm run dev" }] });
    const stop = vi.spyOn(core.runs, "stopBackgroundCommand");

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });

    expect(stop).toHaveBeenCalledWith(thread.id, "dev");
  });

  it("refuses a question asked of an @-mentioned Orcling, whose session isn't the conversation's own", async () => {
    const { thread } = await conversation();
    const guest = await core.orclings.create({ name: "Mango", look: defaultOrclingLook, settings: { agent: "claude", model: "fixture", effort: null, fastMode: false }, permission: "allow" });
    const ask = await core.orclings.ask(guest.id, thread.id, "Remember MANGO", undefined);
    await turn(thread, "mango\n", "orcling-session");
    const [asked] = listEvents(core.db, ask.id, { kinds: ["message.completed"] }).flatMap((event) => (event.type === "message.completed" && event.role === "user" ? [event.messageId] : []));

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: asked!, restore: "conversation" })).rejects.toThrow("Only messages to this conversation's own Claude can be rewound.");
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("refuses a subagent's conversation, which is read-only", async () => {
    const { thread } = await conversation();
    const { spec, handle } = live();
    handle.emit("event", { type: "subagent.started", runId: spec.runId, ts: Date.now(), subagentId: "a", toolCallId: "a", title: "Explore", prompt: "Investigate", agentType: "Explore" });
    handle.emit("event", { type: "subagent.updated", runId: spec.runId, ts: Date.now(), subagentId: "a", status: "completed" });
    core.ledger.flush();
    const child = threads.children(core.db, thread.id)[0]!;

    await expect(core.threads.rewinds.rewind({ id: child.id, messageId: `subagent-prompt:${child.id}`, restore: "conversation" })).rejects.toThrow(
      "A subagent thread is read-only. Continue in its parent thread.",
    );
    expect(rewinds.list(core.db, child.id)).toEqual([]);
  });

  it("refuses conversations on other agents", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Codex", agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
    await expect(core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).rejects.toThrow("Codex conversations can't be rewound yet.");
  });
});

describe("undo and redo", () => {
  it("swap the branches, before and after a new message, carry each on in its own session, and never touch the files", async () => {
    const { thread, run } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const rewound = await nextMessage(thread, "hi", "m3");
    await turn(thread, "hi\n", "fork-session");
    const rewind = rewinds.latest(core.db, thread.id)!;

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    // A second click on the same Undo asks for the branch that already shows, and changes nothing.
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    expect(said(run.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    expect(core.threads.conversationRuns(thread.id).map((r) => r.id)).toEqual([run.id]);
    expect(core.threads.get(thread.id)?.rewinds).toMatchObject([{ branch: "original", undoable: true }]);
    expect(await notes()).toBe("hi\n");
    expect(await nextMessage(thread, "Carry on", "m4")).toMatchObject({ resumeSessionId: "original-session" });
    expect(live().spec.forkSession).toBeUndefined();
    await turn(thread, "carried\n");

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);
    expect(core.threads.conversationRuns(thread.id).map((r) => r.id)).toEqual([run.id, rewound.runId]);
    expect(await nextMessage(thread, "Back here", "m5")).toMatchObject({ resumeSessionId: "fork-session" });
    expect(live().spec.forkSession).toBeUndefined();
  });

  it("tell open windows and phones to load the conversation's runs again, after a rewind, an undo and a redo", async () => {
    const { thread, run } = await conversation();
    const reloaded = () =>
      expect(pushes.splice(0)).toEqual(
        expect.arrayContaining([
          { type: "gap", runIds: [run.id] },
          { type: "invalidate", keys: expect.arrayContaining([`thread:${thread.id}`]) },
        ]),
      );

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    reloaded();
    const rewind = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    reloaded();
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    reloaded();
  });

  it("carry an undone rewind's branch on where the rewind before it left off, when nothing was said in between", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "conversation" });

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });

    expect(await nextMessage(thread, "Second, again", "m3")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
  });

  it("only for the latest rewind", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const older = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "conversation" });

    await expect(core.threads.rewinds.switch({ id: thread.id, rewindId: older.id, to: "original" })).rejects.toThrow("Only the latest rewind can be undone or redone.");
    expect(core.threads.get(thread.id)?.rewinds?.map((marker) => marker.undoable)).toEqual([false, true]);
  });
});
