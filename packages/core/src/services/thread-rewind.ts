import { MESSAGE_NOT_IN_SESSION } from "@openorc/agents";
import { checkpoints, listEvents, rewinds, runs as runRepo, threadQueue, type Db } from "@openorc/db";
import { workspaceTransfer } from "@openorc/git";
import {
  DEFAULT_CLAUDE_ACCOUNT,
  isHarnessId,
  rewindableRun,
  rewindUnavailable,
  unredact,
  type RewindPreview,
  type RpcParams,
  type RpcResults,
  type Thread,
  type ThreadCheckpoint,
} from "@openorc/protocol";
import { executionFolder } from "./conversation-folder.js";
import { outsideChanges, outsideFilesBefore, readOutside, writeOutside, type OutsideFiles } from "./rewind-outside-files.js";
import type { RunService } from "./runs.js";
import { shownBranchSession, type ClaudeFolder } from "./thread-session.js";
import { executionProject } from "./workspace-home.js";
import { WorkspaceInUseError } from "./workspace-writers.js";

const NO_CHECKPOINT = "There's no checkpoint from just before this message.";
const BUSY = "Wait for Claude to finish before rewinding.";
const SWITCH_BUSY = "Wait for Claude to finish before switching back.";
const NOT_OWN = "Only messages to this conversation's own Claude can be rewound.";
const FOLDER_BUSY = "Another conversation is working in this folder. Rewind once it finishes, or rewind the conversation only.";
const SENDING_BUSY = "Wait for the rewind to finish before sending.";

type ShownMessage = NonNullable<ReturnType<typeof rewinds.userMessage>>;

/** Where a rewind leaves the agent's session: a fork of `sessionId` that keeps it up to line `at`, or a fresh session. */
type SessionCut = { fresh: true } | { sessionId: string; at: string };

export interface ThreadRewindDependencies {
  db: Db;
  runs: Pick<RunService, "rewindCut" | "rewindFiles" | "sentText" | "liveRunForThread" | "threadActivity" | "threadBackgroundCommands" | "stopBackgroundCommand" | "closeAndWait">;
  flush(): void;
  /** The conversation, or an error when it is gone. */
  thread(id: string): Thread;
  /** Refuses a conversation no one may change, as a subagent's is. */
  rejectRetiredThread(id: string): void;
  /** What restoring `only` these files from a checkpoint changes in each, in lines, or why they can't go back. */
  restoreChanges(id: string, checkpointId: string, only: readonly string[]): Promise<{ files: RewindPreview["files"]; blocked: string | null }>;
  /** Puts `only` these files back as a checkpoint has them, and leaves every other file as it is. */
  restore(id: string, checkpointId: string, only: readonly string[]): Promise<void>;
  invalidate(keys: string[]): void;
  /** These runs show something else now: windows and phones that hold them load them again. */
  reload(runIds: string[]): void;
  claudeFolder?: ClaudeFolder | undefined;
}

/**
 * Takes a conversation back to one of the user's messages: what came after it is set aside, the files can go back to
 * how they were, and the message returns as a draft. A rewind can be undone and redone; files never change then.
 */
export class ThreadRewinds {
  /** Conversations a rewind, undo or redo is changing now, each with when it ends: a second one waits for nothing and is refused. */
  private readonly changing = new Map<string, Promise<void>>();
  /** Conversations a message is on its way into now, by how many: a rewind, undo or redo would cut it off or set it aside. */
  private readonly arriving = new Map<string, number>();

  constructor(private readonly deps: ThreadRewindDependencies) {}

  async preview({ id, messageId }: RpcParams<"threads.rewindPreview">): Promise<RewindPreview> {
    const thread = this.rewindable(id);
    const message = await this.message(thread, messageId);
    const checkpoint = checkpointBefore(this.deps.db, thread.id, message, messageId);
    return {
      message: { text: message.text, attachments: message.attachments },
      ...(await this.files(thread, message, messageId, checkpoint)),
      commands: this.deps.runs.threadBackgroundCommands(id),
    };
  }

  /** The messages Claude can no longer go back to, so their Rewind is off before anyone clicks it. */
  blocked({ id }: RpcParams<"threads.rewindBlocked">): RpcResults["threads.rewindBlocked"] {
    const thread = this.rewindable(id);
    // A compaction that just finished may still be waiting to be written.
    this.deps.flush();
    const first = startsAfresh(this.deps.db, thread);
    return { messageIds: rewinds.compactedMessages(this.deps.db, id).filter((messageId) => messageId !== first) };
  }

  /**
   * All or nothing: the conversation's cut is found, and the backups of files outside the folder are read and each of
   * those files checked to be writable, before anything changes. Every check that can refuse runs before the files go
   * back, and the files go back before the conversation does, so a failure in either leaves both as they were.
   * Commands the agent left running stop first.
   */
  rewind(params: RpcParams<"threads.rewind">): Promise<RpcResults["threads.rewind"]> {
    return this.alone(params.id, BUSY, () => this.rewindNow(params));
  }

  private async rewindNow({ id, messageId, restore }: RpcParams<"threads.rewind">): Promise<RpcResults["threads.rewind"]> {
    const thread = this.changeable(id);
    const said = this.idleSince(id);
    const message = await this.message(thread, messageId);
    const conversation = restore === "files" ? null : await this.cut(thread, message, messageId);
    const checkpoint = restore === "conversation" ? null : checkpointBefore(this.deps.db, id, message, messageId);
    const own = checkpoint ? await ownFiles(this.deps.db, thread, checkpoint) : [];
    const outside = restore === "conversation" ? [] : await readOutside((await this.outsideFiles(thread, this.folder(thread), message, messageId)).files);
    if (restore !== "conversation" && !checkpoint && !outside.length) throw new Error(NO_CHECKPOINT);
    await this.stopAgent(id, said);
    if (conversation) this.assertUntouched(id, said);
    if (checkpoint) await this.restoreFiles(id, checkpoint.id, own);
    await writeOutside(outside);
    if (!conversation) return { draft: null };
    const fork = "fresh" in conversation ? null : conversation;
    const queued = this.deps.db.transaction(() => {
      rewinds.rewind(this.deps.db, {
        threadId: id,
        messageId,
        eventId: message.eventId,
        originalSession: shownBranchSession(this.deps.db, thread),
        forkFromSession: fork?.sessionId ?? null,
        forkAt: fork?.at ?? null,
      });
      return threadQueue.drain(this.deps.db, id);
    });
    this.changed(id);
    const parts = [message, ...queued];
    return { draft: { text: parts.flatMap((part) => (part.text.trim() ? [part.text] : [])).join("\n\n"), attachments: parts.flatMap((part) => part.attachments) } };
  }

  /**
   * Undo or redo the conversation's latest rewind: the branch asked for shows, and the next message carries it on.
   * Asking for the branch that already shows, as a second click does, changes nothing.
   */
  switch({ id, rewindId, to }: RpcParams<"threads.rewindSwitch">): Promise<null> {
    return this.alone(id, SWITCH_BUSY, () => this.switchNow({ id, rewindId, to }));
  }

  private async switchNow({ id, rewindId, to }: RpcParams<"threads.rewindSwitch">): Promise<null> {
    const thread = this.changeable(id);
    const latest = rewinds.latest(this.deps.db, id);
    if (latest?.id !== rewindId) throw new Error("Only the latest rewind can be undone or redone.");
    if (latest.branch === to) return null;
    const said = this.idleSince(id, SWITCH_BUSY);
    await this.stopAgent(id, said, SWITCH_BUSY);
    this.assertUntouched(id, said, SWITCH_BUSY);
    rewinds.switch(this.deps.db, rewindId, shownBranchSession(this.deps.db, thread));
    this.changed(id);
    return null;
  }

  /**
   * A message on its way into the conversation, until the call it returns says it is in. Refused while a rewind, undo or
   * redo changes the conversation, as each of those is while a message is on its way.
   */
  arrive(id: string): () => void {
    if (this.changing.has(id)) throw new Error(SENDING_BUSY);
    this.arriving.set(id, (this.arriving.get(id) ?? 0) + 1);
    return () => {
      const left = (this.arriving.get(id) ?? 1) - 1;
      if (left) this.arriving.set(id, left);
      else this.arriving.delete(id);
    };
  }

  /** Does `work`, which puts something into the conversation, as a message on its way in: see `arrive`. */
  async arrival<T>(id: string, work: () => Promise<T>): Promise<T> {
    const arrived = this.arrive(id);
    try {
      return await work();
    } finally {
      arrived();
    }
  }

  /** Resolves once no rewind, undo or redo is changing the conversation: news Claude would otherwise lose, such as a task's report, waits for it. */
  async settled(id: string): Promise<void> {
    for (let change = this.changing.get(id); change; change = this.changing.get(id)) await change;
  }

  /** One rewind, undo or redo at a time per conversation, so a double click can't record the same rewind twice, and none while a message is on its way. */
  private async alone<T>(id: string, busy: string, work: () => Promise<T>): Promise<T> {
    if (this.changing.has(id)) throw new Error("This conversation is already being rewound.");
    if (this.arriving.has(id)) throw new Error(busy);
    let done!: () => void;
    this.changing.set(id, new Promise<void>((resolve) => (done = resolve)));
    try {
      return await work();
    } finally {
      this.changing.delete(id);
      done();
    }
  }

  /** The files go back through the checkpoint restore; another conversation holding the folder is said in the rewind's words. */
  private async restoreFiles(id: string, checkpointId: string, own: readonly string[]): Promise<void> {
    try {
      await this.deps.restore(id, checkpointId, own);
    } catch (error) {
      if (error instanceof WorkspaceInUseError) throw new Error(FOLDER_BUSY, { cause: error });
      throw error;
    }
  }

  /** Only a local Claude conversation can rewind. */
  private rewindable(id: string): Thread {
    const thread = this.deps.thread(id);
    const unavailable = rewindUnavailable(thread.agent);
    if (unavailable) throw new Error(unavailable);
    return thread;
  }

  /** A conversation a rewind, undo or redo may change: a rewindable one, other than a subagent's, which is read-only. */
  private changeable(id: string): Thread {
    this.deps.rejectRetiredThread(id);
    return this.rewindable(id);
  }

  /** Refuses a conversation Claude is working in; otherwise, the newest message said in it so far. */
  private idleSince(id: string, busy = BUSY): number {
    if (this.deps.runs.threadActivity(id) !== "idle") throw new Error(busy);
    this.deps.flush();
    return rewinds.lastMessageEvent(this.deps.db, id);
  }

  /**
   * Refuses once something came in since `said` without going through `arrive`, as a compaction, a question to an @-mentioned
   * Orcling or a turn Claude takes up on its own can while a rewind waits: going on would cut it off or set it aside.
   */
  private assertUntouched(id: string, said: number, busy = BUSY): void {
    if (this.idleSince(id, busy) !== said) throw new Error(busy);
  }

  /**
   * A message the conversation still shows, said to its own Claude: not to an @-mentioned Orcling, nor to an agent it had
   * before. Its text is as the user wrote it: the ledger keeps the message with its secrets redacted, and Claude's session
   * keeps it whole.
   */
  private async message(thread: Thread, messageId: string): Promise<ShownMessage> {
    const message = rewinds.userMessage(this.deps.db, thread.id, messageId);
    if (!message) throw new Error("This message is no longer in the conversation.");
    const run = runRepo.get(this.deps.db, message.runId);
    if (!run || !rewindableRun(thread, run)) throw new Error(NOT_OWN);
    if (!message.redacted || !run.externalSessionId || !isHarnessId(run.agent)) return message;
    const folder = this.deps.claudeFolder?.(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT, run.externalSessionId);
    const sent = folder ? await this.deps.runs.sentText(run.agent, { folder, sessionId: run.externalSessionId, messageId }) : null;
    const text = sent ? unredact(message.text, sent) : null;
    return text === null ? message : { ...message, text };
  }

  /**
   * Where the agent's session is cut, read from the session of the run that holds the message. The conversation's first
   * message, or a run without a session, starts over: there is nothing before it to keep, compacted or not.
   */
  private async cut(thread: Thread, message: ShownMessage, messageId: string): Promise<SessionCut> {
    if (startsAfresh(this.deps.db, thread) === messageId) return { fresh: true };
    const run = runRepo.get(this.deps.db, message.runId);
    const sessionId = run?.externalSessionId ?? null;
    if (!run || !sessionId) return { fresh: true };
    const folder = this.deps.claudeFolder?.(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT, sessionId);
    const cut = folder && isHarnessId(run.agent) ? this.deps.runs.rewindCut(run.agent, { folder, sessionId, messageId, text: message.text }) : undefined;
    if (!cut) throw new Error(rewindUnavailable(run.agent) ?? MESSAGE_NOT_IN_SESSION);
    const point = await cut;
    return "at" in point ? { sessionId, at: point.at } : point;
  }

  /** Commands the agent left running stop, and its idle process closes, so the next message starts a run of its own. */
  private async stopAgent(id: string, said: number, busy = BUSY): Promise<void> {
    for (const command of this.deps.runs.threadBackgroundCommands(id)) {
      this.assertUntouched(id, said, busy);
      await this.deps.runs.stopBackgroundCommand(id, command.id);
    }
    this.assertUntouched(id, said, busy);
    const live = this.deps.runs.liveRunForThread(id);
    if (live) await this.deps.runs.closeAndWait(live.id);
  }

  /**
   * What putting the files back changes: inside the folder those the conversation's own turns changed, from the
   * checkpoint, outside it from Claude's backups, and which files outside it stay as they are. Files outside the folder
   * can go back though the message has no checkpoint, but not when the checkpoint can't be restored.
   */
  private async files(
    thread: Thread,
    message: ShownMessage,
    messageId: string,
    checkpoint: ThreadCheckpoint | null,
  ): Promise<Pick<RewindPreview, "files" | "outside" | "outsideStays" | "filesBlocked">> {
    const blocked = (why: string) => ({ files: [], outside: [], outsideStays: [], filesBlocked: why });
    try {
      const inside = checkpoint ? await this.deps.restoreChanges(thread.id, checkpoint.id, await ownFiles(this.deps.db, thread, checkpoint)) : { files: [], blocked: null };
      if (inside.blocked) return blocked(inside.blocked);
      const folder = this.folder(thread);
      const before = await this.outsideFiles(thread, folder, message, messageId);
      const outside = await outsideChanges(before.files, folder);
      if (!checkpoint && !outside.length) return blocked(NO_CHECKPOINT);
      return { files: inside.files, outside, outsideStays: before.stays, filesBlocked: null };
    } catch (error) {
      return blocked(error instanceof Error ? error.message : String(error));
    }
  }

  /** The files Claude's own tools changed outside the conversation's folder from the message on, as they were before it, and those that stay as they are. */
  private outsideFiles(thread: Thread, folder: string, message: ShownMessage, messageId: string): Promise<OutsideFiles> {
    const { db, runs, claudeFolder } = this.deps;
    return outsideFilesBefore({ db, runs, claudeFolder, thread, folder, message: { eventId: message.eventId, runId: message.runId, messageId } });
  }

  /** The conversation's folder, whose files its checkpoints put back. */
  private folder(thread: Thread): string {
    return executionFolder({ thread, task: null }, executionProject(this.deps.db, thread));
  }

  private changed(id: string): void {
    this.deps.invalidate(["threads", `thread:${id}`, `runs:thread:${id}`, `checkpoints:${id}`, `plans:${id}`]);
    this.deps.reload(runRepo.listForThread(this.deps.db, id).map((run) => run.id));
  }
}

/** The message whose rewind starts the agent afresh: the one the conversation opens with, unless it carries on from a fork's parent. */
function startsAfresh(db: Db, thread: Thread): string | null {
  return thread.forkedFromId ? null : rewinds.openingUserMessage(db, thread.id);
}

/**
 * The checkpoint of the files just before a message: the newest saved before its turn ended, other than the one that
 * turn saved itself. The first message's is the conversation's "Starting files". A message sent while a turn was running
 * started no turn, so it has none.
 */
function checkpointBefore(db: Db, threadId: string, message: ShownMessage, messageId: string): ThreadCheckpoint | null {
  const turn = messageTurn(db, message.runId, messageId);
  if (!turn) return null;
  const history = checkpoints.listForThread(db, threadId).filter((row) => row.createdAt <= turn.endedAt && !(row.runId === message.runId && row.turn === turn.index + 1));
  return history.at(-1) ?? null;
}

/**
 * The files in the folder the conversation's own turns changed from a checkpoint on: what each turn's checkpoint changed
 * from the one before it, as the turn's card lists them. Changes saved between turns, the user's or another agent's,
 * and restores don't count.
 */
async function ownFiles(db: Db, thread: Thread, from: ThreadCheckpoint): Promise<string[]> {
  const rootPath = executionProject(db, thread).rootPath;
  const history = checkpoints.listForThread(db, thread.id);
  const start = history.findIndex((row) => row.id === from.id);
  const turns = history.flatMap((row, at) => (at > start && row.runId ? [workspaceTransfer.treeDelta(rootPath, history[at - 1]!.treeSha, row.treeSha)] : []));
  return [...new Set((await Promise.all(turns)).flat().map((entry) => entry.path))];
}

/**
 * The turn of its run a message opened, and when it ended; null for a message that joined a turn already under way:
 * one the agent had started, or one an earlier message had opened before the agent started it. A turn the process never
 * finished ended with its run; everything saved since belongs to later turns.
 */
function messageTurn(db: Db, runId: string, messageId: string): { index: number; endedAt: number } | null {
  let index = 0;
  let busy = false;
  let found = false;
  for (const event of listEvents(db, runId, { kinds: ["message.completed", "turn.started", "turn.completed"], limit: Number.MAX_SAFE_INTEGER, includeRewound: true })) {
    if (event.type === "turn.completed") {
      if (found) return { index, endedAt: event.ts };
      index += 1;
      busy = false;
      continue;
    }
    if (event.type !== "message.completed") {
      busy = true;
      continue;
    }
    if (!found && event.role === "user" && event.messageId === messageId) {
      if (busy) return null;
      found = true;
    }
    busy = true;
  }
  return found ? { index, endedAt: runRepo.get(db, runId)?.endedAt ?? Number.MAX_SAFE_INTEGER } : null;
}
