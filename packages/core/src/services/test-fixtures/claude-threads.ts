import { AcpAdapter, ClaudeAdapter, CodexAdapter, RunHandle, type RewindCut } from "@openorc/agents";
import { listEvents, threadQueue, threads } from "@openorc/db";
import { commitAll, git } from "@openorc/git";
import type { Project, RpcResults, RunSpec, Thread } from "@openorc/protocol";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi, type MockInstance } from "vitest";
import { OpenOrc } from "../../openorc.js";
import type { Broadcast } from "../../transport.js";

/*
 * A core whose Claude conversations, and Codex and ACP agents' ones, run on a stand-in for the agent's process, in a project whose
 * agent writes `notes.txt`. A test file calls `claudeThreads()` once to set it up, then reads these bindings, which each
 * test renews.
 */
export let root: string;
export let core: OpenOrc;
export let project: Project;
/** What each agent process was started with, and its handle, newest last. */
export let started: { spec: RunSpec; handle: RunHandle }[];
export let cutPoint: MockInstance<ClaudeAdapter["cutPoint"]>;
/** What the core told open windows and phones. */
export const pushes: Broadcast[] = [];

export function claudeThreads(): void {
  let dataDir: string;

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
    const start = (spec: RunSpec) => {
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
    };
    vi.spyOn(ClaudeAdapter.prototype, "start").mockImplementation(start);
    vi.spyOn(CodexAdapter.prototype, "start").mockImplementation(start);
    vi.spyOn(AcpAdapter.prototype, "start").mockImplementation(start);
    cutPoint = vi.spyOn(ClaudeAdapter.prototype, "cutPoint").mockImplementation(async (): Promise<RewindCut> => ({ at: "reply-to-first" }));
  });

  afterEach(async () => {
    for (const thread of threads.list(core.db, { projectId: project.id, filter: "all" })) {
      const live = core.runs.liveRunForThread(thread.id);
      if (live) await core.runs.closeAndWait(live.id);
    }
    vi.restoreAllMocks();
  });
}

export const notes = () => readFile(path.join(root, "notes.txt"), "utf8");
export const live = () => started.at(-1)!;

/** The agent's turn: it writes the notes as it goes, then the turn ends and its checkpoint is saved. */
export async function turn(thread: Thread, writes: string, session = "original-session") {
  const { spec, handle } = live();
  handle.emit("event", { type: "session.started", runId: spec.runId, ts: Date.now(), agent: "claude", externalSessionId: session, model: "fixture" });
  await writeFile(path.join(root, "notes.txt"), writes);
  handle.emit("event", { type: "message.completed", runId: spec.runId, ts: Date.now(), messageId: `reply-${writes}`, role: "assistant", text: `Wrote ${writes}` });
  handle.emit("event", { type: "turn.completed", runId: spec.runId, ts: Date.now(), turnId: writes, status: "success", durationMs: 1 });
  await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("idle"), { timeout: 10_000 });
}

/** A conversation of two exchanges, each writing the notes, with Claude unless another agent is named. */
export async function conversation(agent: "claude" | "codex" = "claude") {
  const thread = threads.insert(core.db, { projectId: project.id, title: "Notes", agent, model: null, mode: "act", permissionMode: "trusted" });
  const run = await core.threads.continueThread(thread.id, {
    agent,
    model: undefined,
    effort: undefined,
    attachments: undefined,
    mode: "act",
    permissionMode: "trusted",
    prompt: "First",
    promptMessageId: "m1",
  });
  await turn(thread, "one\n");
  await rpc("runs.send", { runId: run.id, text: "Second", messageId: "m2" });
  await turn(thread, "two\n");
  return { thread, run };
}

/** Starts the next run of the conversation, as the composer's next message does. */
export async function nextMessage(thread: Thread, prompt: string, messageId: string) {
  await core.threads.continueThread(thread.id, {
    agent: thread.agent,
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
export const waiting = (threadId: string, text: string, attachments: string[] = []) => threadQueue.enqueue(core.db, { threadId, text, attachments, requestKey: text });

export const said = (runId: string) => {
  core.ledger.flush();
  return listEvents(core.db, runId, { kinds: ["message.completed"] }).flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
};

/** What a run's page says, as a window or phone asks for it: as `threadId` shows it, or, from an older phone, as its own thread does. */
export async function page(runId: string, threadId?: string) {
  const reply = await core.handle({ type: "rpc", id: 1, method: "events.page", params: { runId, ...(threadId ? { threadId } : {}) } });
  if (reply.type === "rpc.error") throw new Error(reply.message);
  return (reply.result as RpcResults["events.page"]).events.flatMap((event) => (event.type === "message.completed" ? [event.text] : []));
}

/** Calls the core as a window or phone does, so a refusal comes back as the error it shows. */
export async function rpc<M extends keyof RpcResults>(method: M, params: unknown): Promise<RpcResults[M]> {
  const reply = await core.handle({ type: "rpc", id: 1, method, params } as never);
  if (reply.type === "rpc.error") throw new Error(reply.message);
  return (reply as { result: RpcResults[M] }).result;
}

/** What a conversation's transcript shows: the pages of each of its runs, asked for as this conversation. */
export async function transcript(threadId: string) {
  core.ledger.flush();
  const pages = await Promise.all(core.threads.conversationRuns(threadId).map((run) => page(run.id, threadId)));
  return pages.flat();
}
