import { ClaudeAdapter, type RewindCut } from "@openorc/agents";
import type { Thread } from "@openorc/protocol";
import { describe, expect, it, vi } from "vitest";
import { claudeThreads, conversation, core, cutPoint, live, nextMessage, pushes, rpc, transcript, turn } from "./test-fixtures/claude-threads.js";

claudeThreads();

/** Claude takes up a turn and says something of it before the turn ends. */
function working(text: string) {
  const { spec, handle } = live();
  handle.emit("event", { type: "turn.started", runId: spec.runId, ts: Date.now(), turnId: `turn-${text}` });
  handle.emit("event", { type: "message.completed", runId: spec.runId, ts: Date.now(), messageId: `partial-${text}`, role: "assistant", text });
}

/** Cuts above a message, or, when asked to keep it, right after it. */
const cuts = async (input: { keep?: true }): Promise<RewindCut> => ({ at: input.keep ? "the-message-itself" : "reply-above" });

/** A warning that a fork's agent remembers more than the fork shows. */
const goesOn = { type: "log", level: "warn", message: expect.stringMatching(/session goes on/) };

describe("a fork made while Claude works", () => {
  it("stops right after the message Claude was answering, then and once the turn ends, and its Claude keeps that message and nothing after", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    working("Working on it");
    await core.runs.send(run.id, "Also this", { messageId: "m4" });

    const fork = core.threads.fork(thread.id);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third"]);
    await turn(thread, "three\n");

    expect(await transcript(thread.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third", "Working on it", "Also this", "Wrote three\n"]);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third"]);
    cutPoint.mockClear();
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork, "What did you write?", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "the-message-itself" });
    expect(cutPoint).toHaveBeenCalledOnce();
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "original-session", messageId: "m3", text: "Third", keep: true }));
  });

  it("stops in a new run right after the message that started it", async () => {
    const { thread } = await conversation();
    await nextMessage(thread, "Third", "m3");
    working("Working on it");

    const fork = core.threads.fork(thread.id);
    await turn(thread, "three\n");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third"]);
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "the-message-itself" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m3", keep: true }));
  });

  it("stops right after a message OpenOrc sent that started the turn, as another conversation's, and its Claude keeps that message", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "From another conversation", { role: "system", messageId: "s3" });
    working("Working on it");

    const fork = core.threads.fork(thread.id);
    await turn(thread, "three\n");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "From another conversation"]);
    cutPoint.mockClear();
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "the-message-itself" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "s3", text: "From another conversation", keep: true }));
    expect(pushes).not.toContainEqual(goesOn);
  });

  it("stops right after the message that starts a new run, when made before the run's process is ready", async () => {
    const { thread } = await conversation();
    const start = vi.mocked(ClaudeAdapter.prototype.start);
    const launch = start.getMockImplementation()!;
    let fork: Thread | undefined;
    start.mockImplementationOnce((spec, options) => {
      fork = core.threads.fork(thread.id);
      return launch(spec, options);
    });
    await nextMessage(thread, "Third", "m3");
    working("Working on it");
    await turn(thread, "three\n");

    expect(await transcript(fork!.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third"]);
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork!, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "the-message-itself" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m3", keep: true }));
  });

  it("stops right after another conversation's message that starts a new run, when made before the run's process is ready", async () => {
    const { thread, run } = await conversation();
    await core.runs.closeAndWait(run.id);
    const start = vi.mocked(ClaudeAdapter.prototype.start);
    const launch = start.getMockImplementation()!;
    let fork: Thread | undefined;
    start.mockImplementationOnce((spec, options) => {
      fork = core.threads.fork(thread.id);
      return launch(spec, options);
    });
    await core.threads.send(thread.id, "From another conversation", null, { messageId: "s3" });
    working("Working on it");
    await turn(thread, "three\n");

    expect(await transcript(fork!.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "From another conversation"]);
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork!, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "the-message-itself" });
    expect(cutPoint).toHaveBeenCalledWith(expect.objectContaining({ messageId: "s3", text: "From another conversation", keep: true }));
  });

  it("leaves out a turn Claude took up on its own, and says so when its Claude goes on whole", async () => {
    const { thread } = await conversation();
    working("A background task finished");
    await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("running"));

    const fork = core.threads.fork(thread.id);
    await turn(thread, "after the task\n");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    cutPoint.mockClear();
    const spec = await nextMessage(fork, "From the fork", "f1");
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
    expect(cutPoint).not.toHaveBeenCalled();
    expect(pushes).toContainEqual({
      type: "log",
      level: "warn",
      message: expect.stringContaining("past the turn it was forked in, which started with no message to cut after: one Claude took up on its own, or one a task's report started"),
    });
  });

  it("cuts its Claude above what the parent says next when the notice before a turn Claude took up on its own isn't in the session", async () => {
    const { thread, run } = await conversation();
    core.runs.postThreadNotice(thread.id, "notice-1", "A task finished.");
    working("A background task finished");
    await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("running"));

    const fork = core.threads.fork(thread.id);
    await turn(thread, "after the task\n");
    await core.runs.send(run.id, "Fourth", { messageId: "m4" });
    working("Working on four");
    cutPoint.mockClear();
    cutPoint.mockImplementation(async (input) => (input.messageId === "notice-1" ? Promise.reject(new Error("OpenOrc can't find this message in Claude's session.")) : cuts(input)));

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "A task finished."]);
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-above" });
    expect(cutPoint).toHaveBeenLastCalledWith({ folder: expect.any(String), sessionId: "original-session", messageId: "m4", text: "Fourth" });
    expect(pushes).toContainEqual({ type: "log", level: "warn", message: expect.stringContaining("past the turn it was forked in, which it can't be cut after: OpenOrc can't find") });
  });

  it("resumes its Claude whole, and says so, when the session can't be cut after the message", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    working("Working on it");
    const fork = core.threads.fork(thread.id);
    await turn(thread, "three\n");
    cutPoint.mockRejectedValueOnce(new Error("OpenOrc can't find this message in Claude's session."));

    const spec = await nextMessage(fork, "From the fork", "f1");

    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
    expect(pushes).toContainEqual({ type: "log", level: "warn", message: expect.stringContaining("can't find this message") });
  });
});

describe("a fork made while Claude is idle", () => {
  it("shows the parent's last turn whole, and its Claude is cut above what the parent says next, as before", async () => {
    const { thread, run } = await conversation();
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");

    const fork = core.threads.fork(thread.id);
    await core.runs.send(run.id, "Fourth", { messageId: "m4" });
    working("Working on four");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third", "Wrote three\n"]);
    cutPoint.mockClear();
    cutPoint.mockImplementation(cuts);
    expect(await nextMessage(fork, "From the fork", "f1")).toMatchObject({ resumeSessionId: "original-session", forkSession: true, resumeSessionAt: "reply-above" });
    expect(cutPoint).toHaveBeenCalledWith({ folder: expect.any(String), sessionId: "original-session", messageId: "m4", text: "Fourth" });
  });
});

/** Sends with `agent` as the composer does: it resumes that agent's session only when the conversation shows a run of it. */
async function send(thread: Thread, agent: "claude" | "codex", prompt: string, messageId: string) {
  const resume = core.threads.conversationRuns(thread.id).some((run) => run.agent === agent);
  await rpc("runs.start", { threadId: thread.id, agent, mode: "act", permissionMode: "trusted", prompt, messageId, resume });
  return live().spec;
}

describe("a fork whose Claude starts afresh", () => {
  it("hands its Claude what it shows of another agent's turns in its parent, once the parent's Claude turn was rewound", async () => {
    const { thread } = await conversation("codex");
    await send(thread, "claude", "Reply with just OK.", "c1");
    await turn(thread, "ok\n", "claude-session");
    cutPoint.mockResolvedValueOnce({ fresh: true });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "c1", restore: "conversation" });

    const fork = core.threads.fork(thread.id);
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n"]);
    const spec = await send(fork, "claude", "Which code word?", "f1");

    expect(spec.resumeSessionId).toBeUndefined();
    expect(spec.systemPromptAppendix).toContain("- First");
    expect(spec.systemPromptAppendix).toContain("- Second");
    expect(spec.systemPromptAppendix).toContain("Wrote two");
  });

  it("hands its Claude what it still shows of its parent after a rewind to its own first message", async () => {
    const { thread } = await conversation();
    cutPoint.mockResolvedValueOnce({ fresh: true });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    const fork = core.threads.fork(thread.id);
    expect((await send(fork, "claude", "From the fork", "f1")).systemPromptAppendix).toContain("- First");
    await turn(fork, "fork\n", "fork-session");
    cutPoint.mockResolvedValueOnce({ fresh: true });

    await core.threads.rewinds.rewind({ id: fork.id, messageId: "f1", restore: "conversation" });
    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n"]);
    const spec = await send(fork, "claude", "From the fork, again", "f2");

    expect(spec.resumeSessionId).toBeUndefined();
    expect(spec.systemPromptAppendix).toContain("- First");
    expect(spec.systemPromptAppendix).toContain("Wrote one");
    expect(spec.systemPromptAppendix).not.toContain("From the fork");
  });
});

describe("a fork compacted with no process to compact in", () => {
  it("hands the fresh session what the fork shows of its parent too", async () => {
    const { thread } = await conversation();
    const fork = core.threads.fork(thread.id);
    await nextMessage(fork, "From the fork", "f1");
    await turn(fork, "fork\n", "fork-session");
    await core.runs.closeAndWait(live().spec.runId);

    await core.threads.compact(fork.id);

    expect(live().spec.resumeSessionId).toBeUndefined();
    expect(live().spec.systemPromptAppendix).toContain("- First\n- Second\n- From the fork");
  });
});

describe("a fork of an agent whose session can't be cut at a message", () => {
  it("waits for the agent to finish its turn, then shows the turn whole", async () => {
    const { thread, run } = await conversation("codex");
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    working("Working on it");

    expect(() => core.threads.fork(thread.id)).toThrow("Wait for Codex to finish before forking.");
    await turn(thread, "three\n");
    const fork = core.threads.fork(thread.id);

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "Third", "Working on it", "Wrote three\n"]);
  });

  it("goes on whole, and says so, once the parent went on in that session after the fork", async () => {
    const { thread, run } = await conversation("codex");
    const fork = core.threads.fork(thread.id);
    await core.runs.send(run.id, "Third", { messageId: "m3" });
    await turn(thread, "three\n");

    const spec = await nextMessage(fork, "From the fork", "f1");

    expect(await transcript(fork.id)).toEqual(["First", "Wrote one\n", "Second", "Wrote two\n", "From the fork"]);
    expect(spec).toMatchObject({ resumeSessionId: "original-session", forkSession: true });
    expect(spec.resumeSessionAt).toBeUndefined();
    expect(pushes).toContainEqual({
      type: "log",
      level: "warn",
      message: expect.stringContaining("its Codex session goes on whole, past where it was forked: Codex sessions can't be cut at a message."),
    });
  });
});
