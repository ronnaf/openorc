import { MESSAGE_NOT_IN_SESSION } from "@openorc/agents";
import { checkpoints, listEvents, rewinds, runs as runRepo, threadQueue, type Db } from "@openorc/db";
import { treeHash } from "@openorc/git";
import { DEFAULT_CLAUDE_ACCOUNT, isHarnessId, rewindUnavailable, type Project, type RewindPreview, type RpcParams, type RpcResults, type Thread, type ThreadCheckpoint } from "@openorc/protocol";
import type { RunService } from "./runs.js";
import { shownBranchSession, type ClaudeFolder } from "./thread-session.js";
import { treeChanges } from "./tree-changes.js";
import { WorkspaceInUseError } from "./workspace-writers.js";

const NO_CHECKPOINT = "There's no checkpoint from just before this message.";
const BUSY = "Wait for Claude to finish before rewinding.";
const NOT_OWN = "Only messages to this conversation's own Claude can be rewound.";
const FOLDER_BUSY = "Another conversation is working in this folder. Rewind once it finishes, or rewind the conversation only.";

type ShownMessage = NonNullable<ReturnType<typeof rewinds.userMessage>>;

/** Where a rewind leaves the agent's session: a fork of `sessionId` that keeps it up to line `at`, or a fresh session. */
type SessionCut = { fresh: true } | { sessionId: string; at: string };

export interface ThreadRewindDependencies {
  db: Db;
  runs: Pick<RunService, "rewindCut" | "liveRunForThread" | "threadActivity" | "threadBackgroundCommands" | "stopBackgroundCommand" | "closeAndWait">;
  flush(): void;
  /** The conversation, or an error when it is gone. */
  thread(id: string): Thread;
  /** Refuses a conversation no one may change, as a subagent's is. */
  rejectRetiredThread(id: string): void;
  /** Where a checkpoint's files go back to; throws why they can't. */
  restoreTarget(id: string, checkpointId: string): Promise<{ project: Pick<Project, "rootPath">; cwd: string }>;
  restore(id: string, checkpointId: string): Promise<void>;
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
  /** Conversations a rewind, undo or redo is changing now: a second one waits for nothing and is refused. */
  private readonly changing = new Set<string>();

  constructor(private readonly deps: ThreadRewindDependencies) {}

  async preview({ id, messageId }: RpcParams<"threads.rewindPreview">): Promise<RewindPreview> {
    const thread = this.rewindable(id);
    const message = this.message(thread, messageId);
    const checkpoint = checkpointBefore(this.deps.db, thread.id, message, messageId);
    return {
      message: { text: message.text, attachments: message.attachments },
      checkpointId: checkpoint?.id ?? null,
      ...(await this.files(thread, checkpoint)),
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
   * All or nothing: the conversation's cut is found before anything changes, and the files go back before the
   * conversation does, so a failure in either leaves both as they were. Commands the agent left running stop first.
   */
  rewind(params: RpcParams<"threads.rewind">): Promise<RpcResults["threads.rewind"]> {
    return this.alone(params.id, () => this.rewindNow(params));
  }

  private async rewindNow({ id, messageId, restore }: RpcParams<"threads.rewind">): Promise<RpcResults["threads.rewind"]> {
    const thread = this.changeable(id);
    const said = this.idleSince(id);
    const message = this.message(thread, messageId);
    const conversation = restore === "files" ? null : await this.cut(thread, message, messageId);
    const checkpoint = restore === "conversation" ? null : checkpointBefore(this.deps.db, id, message, messageId);
    if (restore !== "conversation" && !checkpoint) throw new Error(NO_CHECKPOINT);
    await this.stopAgent(id, said);
    if (checkpoint) await this.restoreFiles(id, checkpoint.id);
    if (!conversation) return { draft: null };
    this.assertUntouched(id, said);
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
    return this.alone(id, () => this.switchNow({ id, rewindId, to }));
  }

  private async switchNow({ id, rewindId, to }: RpcParams<"threads.rewindSwitch">): Promise<null> {
    const thread = this.changeable(id);
    const latest = rewinds.latest(this.deps.db, id);
    if (latest?.id !== rewindId) throw new Error("Only the latest rewind can be undone or redone.");
    if (latest.branch === to) return null;
    const said = this.idleSince(id);
    await this.stopAgent(id, said);
    this.assertUntouched(id, said);
    rewinds.switch(this.deps.db, rewindId, shownBranchSession(this.deps.db, thread));
    this.changed(id);
    return null;
  }

  /** One rewind, undo or redo at a time per conversation, so a double click can't record the same rewind twice. */
  private async alone<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.changing.has(id)) throw new Error("This conversation is already being rewound.");
    this.changing.add(id);
    try {
      return await work();
    } finally {
      this.changing.delete(id);
    }
  }

  /** The files go back through the checkpoint restore; another conversation holding the folder is said in the rewind's words. */
  private async restoreFiles(id: string, checkpointId: string): Promise<void> {
    try {
      await this.deps.restore(id, checkpointId);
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
  private idleSince(id: string): number {
    if (this.deps.runs.threadActivity(id) !== "idle") throw new Error(BUSY);
    this.deps.flush();
    return rewinds.lastMessageEvent(this.deps.db, id);
  }

  /** Refuses once a message came in since `said`, as one from the phone or another agent can while a rewind waits: going on would cut it off or set it aside. */
  private assertUntouched(id: string, said: number): void {
    if (this.idleSince(id) !== said) throw new Error(BUSY);
  }

  /** A message the conversation still shows, said to its own Claude: not to an @-mentioned Orcling, nor to an agent it had before. */
  private message(thread: Thread, messageId: string): ShownMessage {
    const message = rewinds.userMessage(this.deps.db, thread.id, messageId);
    if (!message) throw new Error("This message is no longer in the conversation.");
    const run = runRepo.get(this.deps.db, message.runId);
    if (run?.agent !== thread.agent || (run.orclingId ?? null) !== (thread.orclingId ?? null)) throw new Error(NOT_OWN);
    return message;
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
    const folder = this.deps.claudeFolder?.(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT);
    const cut = folder && isHarnessId(run.agent) ? this.deps.runs.rewindCut(run.agent, { folder, sessionId, messageId, text: message.text }) : undefined;
    if (!cut) throw new Error(rewindUnavailable(run.agent) ?? MESSAGE_NOT_IN_SESSION);
    const point = await cut;
    return "at" in point ? { sessionId, at: point.at } : point;
  }

  /** Commands the agent left running stop, and its idle process closes, so the next message starts a run of its own. */
  private async stopAgent(id: string, said: number): Promise<void> {
    for (const command of this.deps.runs.threadBackgroundCommands(id)) {
      this.assertUntouched(id, said);
      await this.deps.runs.stopBackgroundCommand(id, command.id);
    }
    this.assertUntouched(id, said);
    const live = this.deps.runs.liveRunForThread(id);
    if (live) await this.deps.runs.closeAndWait(live.id);
  }

  private async files(thread: Thread, checkpoint: ThreadCheckpoint | null): Promise<Pick<RewindPreview, "files" | "filesBlocked">> {
    if (!checkpoint) return { files: [], filesBlocked: NO_CHECKPOINT };
    try {
      const { project, cwd } = await this.deps.restoreTarget(thread.id, checkpoint.id);
      return { files: (await treeChanges(project.rootPath, await treeHash(cwd), checkpoint.treeSha)).files, filesBlocked: null };
    } catch (error) {
      return { files: [], filesBlocked: error instanceof Error ? error.message : String(error) };
    }
  }

  private changed(id: string): void {
    this.deps.invalidate(["threads", `thread:${id}`, `runs:thread:${id}`, `checkpoints:${id}`]);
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
