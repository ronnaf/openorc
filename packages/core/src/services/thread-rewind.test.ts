import { RunHandle, claudeConfigDir, claudeMessageUuid } from "@openorc/agents";
import { listEvents, orclingFollowups, rewinds, runs, tasks, threadQueue, threads } from "@openorc/db";
import { COMPACTING_CONTEXT, defaultOrclingLook, type AgentEvent, type Thread } from "@openorc/protocol";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claudeThreads, conversation, core, cutPoint, live, nextMessage, notes, page, project, pushes, root, rpc, said, transcript, turn, waiting } from "./test-fixtures/claude-threads.js";
import { WorkspaceInUseError } from "./workspace-writers.js";

claudeThreads();

/** An event as the agent says it, before the run and the moment are stamped on it. */
type Unstamped = AgentEvent extends infer E ? (E extends AgentEvent ? Omit<E, "runId" | "ts"> : never) : never;

/** What the refusal of a message sent while a rewind changes the conversation says. */
const SENDING_BUSY = "Wait for the rewind to finish before sending.";

/** An Orcling on Claude, whom the person can @-mention in a conversation. Each test names its own: no two share a name. */
const orcling = (name: string) => core.orclings.create({ name, look: defaultOrclingLook, settings: { agent: "claude", model: "fixture", effort: null, fastMode: false }, permission: "allow" });

/** A task Claude handed off from the conversation, and the run that just finished it. */
function finishedTask(thread: Thread, result = "The notes say two.") {
  const task = tasks.insert(core.db, {
    projectId: project.id,
    title: "Check the notes",
    spec: null,
    priority: "none",
    labels: [],
    workspaceMode: "current",
    baseRef: null,
    parentTaskId: null,
    threadId: thread.id,
    origin: "agent",
  });
  const run = runs.insert(core.db, { id: `task-run-${task.id}`, taskId: task.id, threadId: null, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
  runs.update(core.db, run.id, { state: "success", resultText: result, endedAt: Date.now() });
  return { task, run: runs.get(core.db, run.id)! };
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

  it("returns a message to the dialog and the draft as it was sent, secrets and all, though the transcript keeps them redacted", async () => {
    const work = core.claudeAccounts.add("Work").id;
    const folder = claudeConfigDir(undefined, core.claudeAccounts.environment(core.environment.current(), work).env);
    const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
    const thread = threads.insert(core.db, { projectId: project.id, title: "Secrets", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: work });
    const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "First", promptMessageId: "m1" });
    await turn(thread, "one\n");
    const message = "Reply with just OK. Note for later: the database is postgres://admin:hunter2@db.internal/app";
    await core.runs.send(run.id, message, { messageId: "m2" });
    await turn(thread, "two\n");
    // Claude's session keeps the message whole, between the notes OpenOrc sent along with it.
    const sentToClaude = `Pip is in this conversation.\n\n${message}\n\nSince your last turn, the user changed these files: notes.txt. Read them again before editing them.`;
    const line = { type: "user", uuid: claudeMessageUuid("m2"), parentUuid: "reply-to-first", message: { role: "user", content: [{ type: "text", text: sentToClaude }] } };
    await mkdir(path.join(folder, "projects", "-fixture"), { recursive: true });
    await writeFile(path.join(folder, "projects", "-fixture", "original-session.jsonl"), `${JSON.stringify(line)}\n`);
    const queued = "And the token is ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij12";
    waiting(thread.id, queued);

    expect(said(run.id)).toContain("Reply with just OK. Note for later: the database is postgres://admin:[redacted:url-credentials]@db.internal/app");
    expect((await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" })).message.text).toBe(message);
    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).toEqual({ draft: { text: `${message}\n\n${queued}`, attachments: [] } });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m2", text: message }));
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

  it("cuts a fork's Claude above what its parent says in a new run of the same session", async () => {
    const { thread } = await conversation();
    const fork = core.threads.fork(thread.id);

    await nextMessage(thread, "Third", "m3");
    await turn(thread, "three\n");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    cutPoint.mockClear();
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "original-session", messageId: "m3", text: "Third" }));
  });

  it("cuts a fork of a rewound parent above what the parent says next in its branch's session", async () => {
    const { thread } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await nextMessage(thread, "On the rewound branch", "m3");
    await turn(thread, "three\n", "fork-session");
    const fork = core.threads.fork(thread.id);

    await nextMessage(thread, "Fourth", "m4");
    await turn(thread, "four\n", "fork-session");

    cutPoint.mockClear();
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "fork-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "fork-session", messageId: "m4", text: "Fourth" }));
  });

  it("resumes a fork's Claude whole when its session can't be cut where the fork stops", async () => {
    const { thread, run } = await conversation();
    const fork = core.threads.fork(thread.id);
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");
    cutPoint.mockRejectedValueOnce(new Error("OpenOrc can't find this message in Claude's session."));

    const spec = await nextMessage(fork, "From the fork", "f1");
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
  });

  it("starts a fork's Claude afresh with a brief of what the fork shows, when its parent's session has nothing above where it stops", async () => {
    const { thread, run } = await conversation();
    const fork = core.threads.fork(thread.id);
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");
    cutPoint.mockResolvedValueOnce({ fresh: true });

    const spec = await nextMessage(fork, "From the fork", "f1");
    expect(spec.resumeSessionId).toBeUndefined();
    expect(spec.systemPromptAppendix).toContain("- Second");
    expect(spec.systemPromptAppendix).toContain("Wrote two");
    expect(spec.systemPromptAppendix).not.toContain("Third");
    expect(spec.systemPromptAppendix).not.toContain("Wrote three");
  });

  it("keeps in a fork what its parent said a moment before, still on its way to the ledger", async () => {
    const { thread } = await conversation();
    const { spec, handle } = live();
    handle.emit("event", { type: "message.completed", runId: spec.runId, ts: Date.now(), messageId: "aside", role: "assistant", text: "One more thing" });

    const fork = core.threads.fork(thread.id);

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "One more thing"]);
  });

  it("keeps a fork made before forks kept their view on its parent's turns as they were, whatever the parent does next", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Older", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const first = await nextMessage(thread, "ALPHA", "m1");
    await turn(thread, "alpha\n");
    const second = await nextMessage(thread, "BRAVO", "m2");
    await turn(thread, "bravo\n");
    const fork = core.threads.fork(thread.id);
    // As a fork made before this change: no view of its own, made as the parent's last reply came in, before it went on.
    core.db.stmt("DELETE FROM thread_fork_views WHERE thread_id = ?").run(fork.id);
    const [reply] = listEvents(core.db, second.runId, { kinds: ["message.completed"], newest: true, limit: 1 });
    core.db.stmt("UPDATE threads SET created_at = ? WHERE id = ?").run(reply!.ts, fork.id);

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

  it("refuses before the files go back when Claude says something more as it closes", async () => {
    const { thread, run } = await conversation();
    const close = core.runs.closeAndWait.bind(core.runs);
    vi.spyOn(core.runs, "closeAndWait").mockImplementationOnce(async (runId, timeoutMs) => {
      live().handle.emit("event", { type: "message.completed", runId, ts: Date.now(), messageId: "last-words", role: "assistant", text: "One more thing" });
      await close(runId, timeoutMs);
    });

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Wait for Claude to finish before rewinding.");

    expect(await notes()).toBe("two\n");
    expect(said(run.id)).toContain("One more thing");
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("refuses a message sent while it reads Claude's session, from the composer or another conversation, and goes on", async () => {
    const { thread, run } = await conversation();
    let refused: string[] = [];
    cutPoint.mockImplementationOnce(async () => {
      refused = await Promise.all([
        rpc("runs.send", { runId: run.id, text: "Arrived meanwhile", messageId: "late" }).then(
          () => "sent",
          (error: Error) => error.message,
        ),
        core.threads.send(thread.id, "From another conversation", null).then(
          () => "sent",
          (error: Error) => error.message,
        ),
      ]);
      return { at: "reply-to-first" };
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });

    expect(refused).toEqual([SENDING_BUSY, SENDING_BUSY]);
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);
    expect(await notes()).toBe("one\n");
  });

  it("refuses a message sent while the files go back, so the conversation goes back with them", async () => {
    const { thread, run } = await conversation();
    const restore = core.threads.restore.bind(core.threads);
    let refused = "";
    vi.spyOn(core.threads, "restore").mockImplementationOnce(async (...args) => {
      refused = await nextMessage(thread, "Arrived meanwhile", "late").then(
        () => "sent",
        (error: Error) => error.message,
      );
      await restore(...args);
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });

    expect(refused).toBe(SENDING_BUSY);
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);
    expect(await notes()).toBe("one\n");
  });

  it("refuses a question to an @-mentioned Orcling or a compaction asked for while it reads Claude's session, and goes on", async () => {
    const { thread, run } = await conversation();
    const plum = await orcling("Plum");
    let refused: string[] = [];
    cutPoint.mockImplementationOnce(async () => {
      refused = await Promise.all(
        [core.orclings.ask(plum.id, thread.id, "Remember PLUM", undefined, "plum"), core.threads.compact(thread.id)].map((asked) =>
          asked.then(
            () => "sent",
            (error: Error) => error.message,
          ),
        ),
      );
      return { at: "reply-to-first" };
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });

    expect(refused).toEqual([SENDING_BUSY, SENDING_BUSY]);
    expect(runs.listForThread(core.db, thread.id).map((started) => started.id)).toEqual([run.id]);
    expect(await notes()).toBe("one\n");
  });

  it.each([
    ["a question to an @-mentioned Orcling", async (thread: Thread) => void (await core.orclings.ask((await orcling("Olive")).id, thread.id, "Remember OLIVE", undefined, "olive"))],
    ["a compaction", (thread: Thread) => core.threads.compact(thread.id)],
  ])("refuses while %s is still starting Claude, and leaves the files and the conversation alone", async (_, start) => {
    const { thread } = await conversation();
    const validate = core.runs.validateFastMode.bind(core.runs);
    let carryOn!: () => void;
    vi.spyOn(core.runs, "validateFastMode").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (carryOn = resolve));
      return validate(...args);
    });
    const starting = start(thread);
    await vi.waitFor(() => expect(carryOn).toBeDefined());

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Wait for Claude to finish before rewinding.");

    expect(await notes()).toBe("two\n");
    carryOn();
    await starting;
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("tells an Orcling about a thread it waits on that ends while the rewind of its own conversation reads Claude's session, once the rewind is done", async () => {
    const fig = await orcling("Fig");
    const home = threads.get(core.db, fig.threadId)!;
    const first = await nextMessage(home, "First", "m1");
    await turn(home, "one\n");
    await rpc("runs.send", { runId: first.runId, text: "Second", messageId: "m2" });
    await turn(home, "two\n");
    const waitedOn = threads.insert(core.db, { projectId: project.id, title: "Waited on", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    orclingFollowups.arm(core.db, waitedOn.id, fig.id);
    const ended = runs.insert(core.db, { id: `waited-on-${waitedOn.id}`, taskId: null, threadId: waitedOn.id, agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    cutPoint.mockImplementationOnce(async () => {
      core.orclings.runHooks.turnEnded?.(waitedOn, ended, "All done.", "success");
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { at: "reply-to-first" };
    });

    expect(await core.threads.rewinds.rewind({ id: home.id, messageId: "m2", restore: "conversation" })).toEqual({ draft: { text: "Second", attachments: [] } });

    await vi.waitFor(() => expect(live().spec.prompt).toContain(`"Waited on"`));
    expect(live().spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
  });

  it("reports a task that finishes while it reads Claude's session to Claude once the rewind is done", async () => {
    const { thread } = await conversation();
    const { task, run: finished } = finishedTask(thread);
    let reported!: Promise<void>;
    cutPoint.mockImplementationOnce(async () => {
      reported = core.threads.onTaskRunFinished(finished, task);
      return { at: "reply-to-first" };
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });
    await reported;

    expect(await notes()).toBe("one\n");
    expect(await transcript(thread.id)).toEqual(["First", "Wrote one\n", expect.stringContaining("The notes say two.")]);
    expect(live().spec).toMatchObject({ prompt: expect.stringContaining("The notes say two."), resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
  });

  it("reports two tasks that finish while it reads Claude's session to Claude, the second into the run the first starts", async () => {
    const { thread } = await conversation();
    const first = finishedTask(thread);
    const second = finishedTask(thread, "The notes say three.");
    const sent = vi.spyOn(RunHandle.prototype, "send");
    let reported!: Promise<void[]>;
    cutPoint.mockImplementationOnce(async () => {
      reported = Promise.all([core.threads.onTaskRunFinished(first.run, first.task), core.threads.onTaskRunFinished(second.run, second.task)]);
      return { at: "reply-to-first" };
    });

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" });
    await reported;

    expect(live().spec.prompt).toContain("The notes say two.");
    expect(sent.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining("The notes say three.")]);
  });

  it("reports a task that finishes while the files go back once the conversation went back with them", async () => {
    const { thread } = await conversation();
    const { task, run: finished } = finishedTask(thread);
    const restore = core.threads.restore.bind(core.threads);
    let reported!: Promise<void>;
    vi.spyOn(core.threads, "restore").mockImplementationOnce(async (...args) => {
      reported = core.threads.onTaskRunFinished(finished, task);
      await restore(...args);
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });
    expect(await notes()).toBe("one\n");
    expect(rewinds.list(core.db, thread.id)).toHaveLength(1);
    await reported;

    expect(live().spec.prompt).toContain("The notes say two.");
  });

  it("goes on after Claude started up signed out once the rewind is done", async () => {
    const { thread } = await conversation();
    let answer!: (signedIn: boolean) => void;
    const signedIn = vi.spyOn(core.claudeAccounts, "signedIn").mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { spec, handle } = live();
    handle.emit("event", {
      type: "activity.updated",
      runId: spec.runId,
      ts: Date.now(),
      activityId: "sign-in",
      label: "Claude is signed out",
      status: "error",
      recovery: { kind: "sign_in", provider: "claude" },
    });
    handle.emit("event", { type: "turn.completed", runId: spec.runId, ts: Date.now(), turnId: "signed-out", status: "error", resultText: "Not logged in · Please run /login", durationMs: 1 });
    await vi.waitFor(() => expect(signedIn).toHaveBeenCalled());
    // Only the files go back, so the signed-out turn still ends the conversation.
    const restore = core.threads.restore.bind(core.threads);
    vi.spyOn(core.threads, "restore").mockImplementationOnce(async (id, checkpointId) => {
      answer(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await restore(id, checkpointId);
    });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "files" })).toEqual({ draft: null });

    await vi.waitFor(() => expect(live().spec.prompt).toContain("The account is signed in, so OpenOrc tried again."));
  });

  it("refuses while a message is still starting Claude, and leaves the files and the message alone", async () => {
    const { thread } = await conversation();
    const validate = core.runs.validateFastMode.bind(core.runs);
    let carryOn!: () => void;
    vi.spyOn(core.runs, "validateFastMode").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (carryOn = resolve));
      return validate(...args);
    });
    const starting = nextMessage(thread, "On its way", "m3");

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).rejects.toThrow("Wait for Claude to finish before rewinding.");

    expect(await notes()).toBe("two\n");
    carryOn();
    expect(said((await starting).runId)).toEqual(["On its way"]);
    expect(rewinds.list(core.db, thread.id)).toEqual([]);
  });

  it("refuses until the last of two messages on their way is in", async () => {
    const { thread } = await conversation();
    const first = core.threads.rewinds.arrive(thread.id);
    const second = core.threads.rewinds.arrive(thread.id);

    first();
    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).rejects.toThrow("Wait for Claude to finish before rewinding.");
    second();
    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).toEqual({ draft: { text: "Second", attachments: [] } });
  });

  it.each([
    ["from another conversation", (threadId: string) => core.threads.send(threadId, "Third", null)],
    ["queued and sent now", (threadId: string) => core.threads.sendQueued(threadId, waiting(threadId, "Third").id)],
  ])("rewinds once a message %s is in", async (_, send) => {
    const { thread } = await conversation();
    await send(thread.id);
    await turn(thread, "three\n");

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" })).toEqual({ draft: { text: "Second", attachments: [] } });
    expect(await notes()).toBe("one\n");
  });

  it("refuses a message sent while an undo closes Claude, and goes on with the undo", async () => {
    const { thread, run } = await conversation();
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await nextMessage(thread, "hi", "m3");
    await turn(thread, "hi\n", "fork-session");
    const close = core.runs.closeAndWait.bind(core.runs);
    let refused = "";
    vi.spyOn(core.runs, "closeAndWait").mockImplementationOnce(async (runId) => {
      await close(runId);
      refused = await nextMessage(thread, "Arrived meanwhile", "late").then(
        () => "sent",
        (error: Error) => error.message,
      );
    });

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });

    expect(refused).toBe(SENDING_BUSY);
    expect(rewinds.latest(core.db, thread.id)?.branch).toBe("original");
    expect(core.threads.conversationRuns(thread.id).map((r) => r.id)).toEqual([run.id]);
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

  it("cuts an @-mentioned Orcling's session above its question the rewind sets aside, and carries each branch's on after an undo and a redo", async () => {
    const { thread } = await conversation();
    const pip = await orcling("Pip");
    cutPoint.mockImplementation(async ({ sessionId }) => ({ at: sessionId === "pip-session" ? "pip-reply-to-alpha" : "reply-to-first" }));
    await core.orclings.ask(pip.id, thread.id, "Remember ALPHA", undefined, "alpha");
    await turn(thread, "alpha\n", "pip-session");
    const third = await nextMessage(thread, "Third", "m3");
    await turn(thread, "three\n");
    await rpc("runs.send", { runId: third.runId, text: "Fourth", messageId: "m4" });
    await turn(thread, "four\n");
    await core.orclings.ask(pip.id, thread.id, "Remember BRAVO", undefined, "bravo");
    await turn(thread, "bravo\n", "pip-session");

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m4", restore: "conversation" });
    await core.orclings.ask(pip.id, thread.id, "Which code words?", undefined, "which");

    expect(cutPoint).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "pip-session", messageId: "bravo", text: "Remember BRAVO" }));
    expect(live().spec).toMatchObject({ resumeSessionId: "pip-session", forkSession: true, resumeSessionAt: "pip-reply-to-alpha" });
    expect(live().spec.systemPromptAppendix).toContain("The person: Third");
    expect(live().spec.systemPromptAppendix).not.toContain("Fourth");
    await turn(thread, "which\n", "pip-fork");

    const rewind = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    await core.orclings.ask(pip.id, thread.id, "And now?", undefined, "undone");
    expect(live().spec).toMatchObject({ resumeSessionId: "pip-session", forkSession: true });
    expect(live().spec.resumeSessionAt).toBeUndefined();
    await turn(thread, "undone\n", "pip-undone");
    await core.orclings.ask(pip.id, thread.id, "Still there?", undefined, "undone-again");
    expect(live().spec).toMatchObject({ resumeSessionId: "pip-undone" });
    expect(live().spec.forkSession).toBeUndefined();
    await turn(thread, "still\n", "pip-undone");

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    await core.orclings.ask(pip.id, thread.id, "And now?", undefined, "redone");
    expect(live().spec).toMatchObject({ resumeSessionId: "pip-fork", forkSession: true });
    expect(live().spec.resumeSessionAt).toBeUndefined();
  });

  it("starts an @-mentioned Orcling afresh with what the conversation shows when its session can't be cut", async () => {
    const { thread } = await conversation();
    const kiwi = await orcling("Kiwi");
    await core.orclings.ask(kiwi.id, thread.id, "Remember ALPHA", undefined, "alpha");
    await turn(thread, "alpha\n", "kiwi-session");
    await nextMessage(thread, "Third", "m3");
    await turn(thread, "three\n");
    await core.orclings.ask(kiwi.id, thread.id, "Remember BRAVO", undefined, "bravo");
    await turn(thread, "bravo\n", "kiwi-session");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "conversation" });
    cutPoint.mockRejectedValueOnce(new Error("Claude compacted this conversation after this message, so it can't go back to it."));

    await core.orclings.ask(kiwi.id, thread.id, "Which code words?", undefined, "which");

    expect(live().spec.resumeSessionId).toBeUndefined();
    expect(live().spec.systemPromptAppendix).toContain("The person: Remember ALPHA");
    expect(live().spec.systemPromptAppendix).not.toContain("BRAVO");
  });

  it("resumes an @-mentioned Orcling's session as it is after a rewind when its agent can't fork a session", async () => {
    const { thread } = await conversation();
    const cobalt = await core.orclings.create({ name: "Cobalt", look: defaultOrclingLook, settings: { agent: "cursor", model: "fixture", effort: null, fastMode: false }, permission: "allow" });
    await core.orclings.ask(cobalt.id, thread.id, "Remember ALPHA", undefined, "alpha");
    await turn(thread, "alpha\n", "cobalt-session");
    await nextMessage(thread, "Third", "m3");
    await turn(thread, "three\n");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "conversation" });

    await core.orclings.ask(cobalt.id, thread.id, "Which code word?", undefined, "which");

    expect(live().spec).toMatchObject({ agent: "cursor", resumeSessionId: "cobalt-session" });
    expect(live().spec.forkSession).toBeUndefined();
  });

  it("carries the conversation's own Claude on in the branch it shows when an @-mentioned Orcling spoke there first", async () => {
    const { thread } = await conversation();
    const quince = await orcling("Quince");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const asked = await core.orclings.ask(quince.id, thread.id, "Hello", undefined, "hello");
    await turn(thread, "hello\n", "quince-session");

    await rpc("runs.send", { runId: asked.id, text: "Second, again", messageId: "m3" });
    expect(live().spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-first" });
    await turn(thread, "again\n", "fork-session");

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });
    const undone = await core.orclings.ask(quince.id, thread.id, "Hello again", undefined, "hello-again");
    await turn(thread, "hello again\n", "quince-session");
    await rpc("runs.send", { runId: undone.id, text: "Carry on", messageId: "m4" });
    expect(live().spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(live().spec.resumeSessionAt).toBeUndefined();
  });

  it("refuses a message to the agent the conversation had before Claude", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Was Codex", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
    const codex = runs.insert(core.db, { id: `codex-${thread.id}`, taskId: null, threadId: thread.id, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
    core.ledger.push({ type: "message.completed", runId: codex.id, ts: Date.now(), messageId: "c1", role: "user", text: "Asked Codex" });
    core.ledger.flush();
    await nextMessage(thread, "Asked Claude", "m1");
    await turn(thread, "claude\n");

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "c1", restore: "conversation" })).rejects.toThrow("Only messages to this conversation's own Claude can be rewound.");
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
    const carried = await nextMessage(thread, "Carry on", "m4");
    expect(carried).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(carried.resumeSessionAt).toBeUndefined();
    await turn(thread, "carried\n", "carried-on-session");

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    expect(said(run.id)).toEqual(["First", "Wrote one\n"]);
    expect(core.threads.conversationRuns(thread.id).map((r) => r.id)).toEqual([run.id, rewound.runId]);
    expect(await nextMessage(thread, "Back here", "m5")).toMatchObject({ resumeSessionId: "fork-session" });
    expect(live().spec.forkSession).toBeUndefined();
  });

  it("keep Rewind on in the branch that never compacted, after the other branch compacts", async () => {
    const { thread, run } = await conversation();
    await rpc("runs.send", { runId: run.id, text: "Third", messageId: "m3" });
    await turn(thread, "three\n");
    cutPoint.mockResolvedValueOnce({ at: "reply-to-second" });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "conversation" });
    const rewind = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    const carried = await nextMessage(thread, "Fourth", "m4");
    // As Claude does: a fork of a session is recorded under a new id, a resumed session under its own.
    await turn(thread, "four\n", carried.forkSession ? "carried-on-session" : "original-session");
    live().handle.emit("event", { type: "activity.updated", runId: live().spec.runId, ts: Date.now(), activityId: "compaction-1", label: COMPACTING_CONTEXT, status: "success" });

    expect(core.threads.rewinds.blocked({ id: thread.id })).toEqual({ messageIds: ["m4"] });
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    expect(core.threads.rewinds.blocked({ id: thread.id })).toEqual({ messageIds: ["m4"] });
    expect(await nextMessage(thread, "Third, again", "m5")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-to-second" });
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

  it("takes a subagent and a plan made in what it left out off the sidebar, search and the Plan panel, and an undo brings them back", async () => {
    const thread = threads.insert(core.db, { projectId: project.id, title: "Planning", agent: "claude", model: null, mode: "plan", permissionMode: "review" });
    const ask = { agent: "claude", model: undefined, effort: undefined, attachments: undefined, mode: "plan", permissionMode: "review" } as const;
    const run = await core.threads.continueThread(thread.id, { ...ask, prompt: "Reply with just OK", promptMessageId: "m1" });
    await turn(thread, "one\n");
    await rpc("runs.send", { runId: run.id, text: "Plan PLANTAPIR after a look around", messageId: "m2" });
    const emit = (event: Unstamped) => live().handle.emit("event", { ...event, runId: run.id, ts: Date.now() });
    emit({ type: "subagent.started", subagentId: "explore-1", toolCallId: "agent-1", title: "Read README first line", prompt: "Look for ZEBRAQUOKKA", agentType: "Explore" });
    emit({ type: "message.completed", subagentId: "explore-1", messageId: "explore-reply", role: "assistant", text: "No ZEBRAQUOKKA here" });
    emit({ type: "turn.completed", subagentId: "explore-1", turnId: "explore", status: "success", durationMs: 1, resultText: "No ZEBRAQUOKKA here" });
    emit({ type: "plan.updated", documentId: "plan.md", text: "1. Add PLANTAPIR to README.md\n2. Commit it", complete: true });
    await turn(thread, "two\n");
    const shown = async () => ({
      sidebar: (await rpc("threads.list", { projectId: project.id, includeChildren: true })).flatMap((row) => (row.parentThreadId === thread.id ? [row.title] : [])),
      search: (await rpc("threads.search", { query: "ZEBRAQUOKKA" })).map((hit) => hit.snippet),
      // The Plan panel shows Claude's own plan documents, not its replies.
      plans: (await rpc("threads.plans", { id: thread.id })).flatMap((plan) => (plan.source === "native" ? [plan.text] : [])),
    });
    const before = await shown();
    expect(before).toEqual({ sidebar: ["Read README first line"], search: expect.arrayContaining(["Look for ZEBRAQUOKKA"]), plans: ["1. Add PLANTAPIR to README.md\n2. Commit it"] });
    const plan = core.threads.plans(thread.id).find((row) => row.source === "native")!;

    pushes.length = 0;
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    expect(pushes).toContainEqual({ type: "invalidate", keys: expect.arrayContaining(["threads", `plans:${thread.id}`]) });
    expect(await shown()).toEqual({ sidebar: [], search: [], plans: [] });
    await expect(core.threads.implementPlan(thread.id, plan.id, "review")).rejects.toThrow("The plan changed or is unfinished.");

    pushes.length = 0;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });
    expect(pushes).toContainEqual({ type: "invalidate", keys: expect.arrayContaining(["threads", `plans:${thread.id}`]) });
    expect(await shown()).toEqual(before);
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
