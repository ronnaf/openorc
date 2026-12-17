import { rewinds, threads } from "@openorc/db";
import type { Thread } from "@openorc/protocol";
import { describe, expect, it, vi } from "vitest";
import { claudeThreads, core, cutPoint, live, nextMessage, project, rpc, started } from "./test-fixtures/claude-threads.js";

claudeThreads();

const LIMIT = "You've hit your 5-hour limit";

const newThread = () => threads.insert(core.db, { projectId: project.id, title: "Notes", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });

/** Claude's turn ends, reporting how full the conversation is; a failed one says why. */
async function ended(thread: Thread, contextTokens: number, failure?: string) {
  const { spec, handle } = live();
  handle.emit("event", { type: "session.started", runId: spec.runId, ts: Date.now(), agent: "claude", externalSessionId: "original-session", model: "fixture" });
  if (!failure) handle.emit("event", { type: "message.completed", runId: spec.runId, ts: Date.now(), messageId: `reply-${contextTokens}`, role: "assistant", text: "Done" });
  handle.emit("event", {
    type: "turn.completed",
    runId: spec.runId,
    ts: Date.now(),
    turnId: String(contextTokens),
    status: failure ? "error" : "success",
    durationMs: 1,
    ...(failure ? { resultText: failure } : {}),
    usage: { inputTokens: 1, outputTokens: 1, contextTokens, contextWindow: 200_000 },
  });
  await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("idle"), { timeout: 10_000 });
}

/** Three turns in one Claude session, filling its context to 1,000, then 3,000; the third fails at 5,000. */
async function failedThirdTurn() {
  const thread = newThread();
  await nextMessage(thread, "First", "m1");
  await ended(thread, 1_000);
  await rpc("runs.send", { runId: live().spec.runId, text: "Second", messageId: "m2" });
  await ended(thread, 3_000);
  await rpc("runs.send", { runId: live().spec.runId, text: "Third", messageId: "m3" });
  await ended(thread, 5_000, LIMIT);
  return thread;
}

/** What the thread's card and the conversation's banner say of its session, and how full its context reads. */
const shown = (thread: Thread) => ({ session: core.runs.threadSession(thread.id).status, context: core.runs.threadContext(thread.id)?.used ?? null });

/** A finished task's report, which joins the conversation as a notice on its newest run. */
const report = (thread: Thread) => expect(core.runs.postThreadNotice(thread.id, `task-report-${thread.id}`, "The notes say two.")).toBe(true);

describe("a rewind past a failed turn", () => {
  it("leaves the failure, and the context it reached, on the branch it set aside", async () => {
    const thread = newThread();
    await nextMessage(thread, "First", "m1");
    await ended(thread, 1_000);
    await core.runs.closeAndWait(live().spec.runId);
    await nextMessage(thread, "Second", "m2");
    await ended(thread, 5_000, LIMIT);
    expect(shown(thread)).toEqual({ session: "error", context: 5_000 });

    expect(await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" })).toEqual({ draft: { text: "Second", attachments: [] } });
    expect(shown(thread)).toEqual({ session: "idle", context: 1_000 });
    report(thread);
    expect(shown(thread)).toEqual({ session: "idle", context: 1_000 });

    const rewind = rewinds.latest(core.db, thread.id)!;
    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "original" });
    expect(shown(thread)).toEqual({ session: "error", context: 5_000 });

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewind.id, to: "rewound" });
    expect(shown(thread)).toEqual({ session: "idle", context: 1_000 });
  });

  it("reads the context where the turns still shown left it when the failed turn ran in the same session", async () => {
    const thread = await failedThirdTurn();
    expect(shown(thread)).toEqual({ session: "error", context: 5_000 });

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m3", restore: "conversation" });
    expect(shown(thread)).toEqual({ session: "idle", context: 3_000 });
    report(thread);
    expect(shown(thread)).toEqual({ session: "idle", context: 3_000 });

    await core.threads.rewinds.switch({ id: thread.id, rewindId: rewinds.latest(core.db, thread.id)!.id, to: "original" });
    expect(shown(thread)).toEqual({ session: "error", context: 5_000 });
  });

  it("doesn't send Claude on by itself into the branch after it set aside a turn that failed signed out", async () => {
    const thread = newThread();
    await nextMessage(thread, "First", "m1");
    await ended(thread, 1_000);
    await rpc("runs.send", { runId: live().spec.runId, text: "Second", messageId: "m2" });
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
    // The account reads signed in while the rewind reads Claude's session, so the retry waits for the rewind, then checks again.
    cutPoint.mockImplementationOnce(async () => {
      answer(true);
      return { at: "reply-to-first" };
    });
    const continued = vi.spyOn(core.threads, "continueThread");
    const starts = started.length;

    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "conversation" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(continued).not.toHaveBeenCalled();
    expect(started).toHaveLength(starts);
    expect(core.runs.threadSession(thread.id).status).toBe("idle");
  });
});
