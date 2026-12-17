import { LiveInputUnavailable } from "@openorc/agents";
import { audit, orclings, redact, runs as runRepo, threadQueue, threads, type Db } from "@openorc/db";
import type { QueuedMessage, Run, Thread, ThreadMessage } from "@openorc/protocol";
import { randomUUID } from "node:crypto";
import type { Logger } from "../transport.js";
import type { RunService } from "./runs.js";
import { staysResolved, type MessageOrigin } from "./thread-keep-resolved.js";
import type { ThreadService } from "./threads.js";

type ContinueThreadInput = Parameters<ThreadService["continueThread"]>[1];

/** Owns durable messages, one drain per thread, and the task-start reservation that pauses draining. */
export class ThreadMessageQueue {
  private readonly draining = new Map<string, Promise<void>>();
  private readonly reservedTaskThreads = new Set<string>();
  private closing = false;

  constructor(
    private readonly db: Db,
    private readonly runs: RunService,
    private readonly invalidate: (keys: string[]) => void,
    private readonly log: Logger,
    private readonly rejectRetiredThread: (id: string | null) => void,
    private readonly continueThread: (id: string, input: ContinueThreadInput) => Promise<Run>,
    private readonly publicQueueFollowUp: ThreadService["queueFollowUp"],
    private readonly publicStopAccepting: ThreadService["stopAccepting"],
    private readonly arrive: ThreadService["rewinds"]["arrive"],
  ) {}

  private thread(id: string): Thread {
    const thread = threads.get(this.db, id);
    if (!thread) throw new Error(`thread ${id} not found`);
    return thread;
  }

  /** A queued message is on its way into its thread. A cloud thread's first one waits here until its sandbox is built. */
  get delivering(): boolean {
    return this.draining.size > 0;
  }

  hasTaskThreadReservation(id: string): boolean {
    return this.reservedTaskThreads.has(id);
  }

  reserveTaskThread(id: string): void {
    if (this.reservedTaskThreads.has(id)) throw new Error("This conversation is already starting work.");
    this.reservedTaskThreads.add(id);
  }

  releaseTaskThread(id: string): void {
    this.reservedTaskThreads.delete(id);
    void this.drainQueue(id);
  }

  recordMessage(threadId: string, message: ThreadMessage): void {
    this.thread(threadId);
    this.db
      .stmt(
        `INSERT INTO thread_messages (id, thread_id, role, text, created_at, attachments) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id, id) DO UPDATE SET attachments = COALESCE(excluded.attachments, thread_messages.attachments)`,
      )
      .run(message.id, threadId, message.role, redact(message.text).text, message.createdAt, message.attachments?.length ? JSON.stringify(message.attachments) : null);
    threads.touch(this.db, threadId);
    this.invalidate(["threads", `thread:${threadId}`]);
  }

  /* Queue */

  /**
   * Accept once, durably. Provider delivery is a separate, recoverable step. `origin` says whether the person wrote it:
   * work they did not write waits in a thread its project keeps resolved, and is delivered once they reopen it.
   */
  queueFollowUp({ origin, ...input }: { threadId: string; text: string; attachments?: string[]; requestKey: string; origin: MessageOrigin }): { messageId: string } {
    if (this.closing) throw new Error("OpenOrc is closing.");
    this.rejectRetiredThread(input.threadId);
    const thread = this.thread(input.threadId);
    if ((!input.text.trim() && !input.attachments?.length) || !input.requestKey.trim()) throw new Error("A message and request key are required.");
    // A message brings a resolved thread back, unless the person did not write it and its project keeps it resolved.
    if ((origin === "person" || !this.staysResolved(thread.id)) && thread.archivedAt !== null) this.reopen(thread.id);
    const message = threadQueue.enqueue(this.db, { ...input, attachments: input.attachments ?? [] });
    this.invalidate(["threads", `thread:${thread.id}`]);
    // Let the caller finish linking its durable receipt before attempting delivery.
    if (message.state === "pending") void Promise.resolve().then(() => this.drainQueue(thread.id));
    return { messageId: message.id };
  }

  /** A message the person wrote. */
  queue(id: string, text: string, attachments: string[] = [], requestKey: string = randomUUID()): QueuedMessage[] {
    this.publicQueueFollowUp({ threadId: id, text, attachments, requestKey, origin: "person" });
    return threadQueue.list(this.db, id);
  }

  /**
   * OpenOrc's own message, such as an automation's or a board column's, which the person did not write. One that may be
   * passed here again, as a team answer is until the server hears it arrived, names itself with `requestKey` and is queued once.
   */
  queueAutomatic(id: string, text: string, requestKey: string = randomUUID()): QueuedMessage[] {
    this.publicQueueFollowUp({ threadId: id, text, requestKey, origin: "automatic" });
    return threadQueue.list(this.db, id);
  }

  /** Whether work the person did not write leaves this thread in Resolved (thread-keep-resolved.ts). */
  staysResolved(id: string): boolean {
    return staysResolved(this.db, id, { pending: () => this.runs.pending(), invalidate: this.invalidate });
  }

  /** What the person writes brings a resolved thread back, whichever way it goes in, as a queued message does. */
  reopenForMessage(id: string): void {
    this.rejectRetiredThread(id);
    if (this.thread(id).archivedAt === null) return;
    this.reopen(id);
    this.invalidate(["threads", `thread:${id}`]);
  }

  /**
   * A start in a resolved thread brings it back. One the person did not make, such as an Orcling's, is refused where the
   * project keeps resolved threads resolved: a run there would work unseen, and bringing the thread back is the person's call.
   */
  reopenForStart(thread: Thread, origin: MessageOrigin): void {
    if (origin === "automatic" && this.staysResolved(thread.id))
      throw new Error(`The thread "${thread.title}" is resolved, and its project keeps resolved threads resolved. Ask the person to reopen it.`);
    if (thread.archivedAt !== null) this.reopen(thread.id);
  }

  /**
   * Brings a thread back from Resolved with the threads resolved along with it. A message held in one of those while
   * it was there, such as an automation's in a project that keeps resolved threads resolved, goes out now; the caller
   * sees to the thread's own queue.
   */
  reopen(id: string): void {
    for (const under of threads.reopen(this.db, id)) void Promise.resolve().then(() => this.drainQueue(under));
  }

  recoverQueue(): void {
    threadQueue.recover(this.db);
    for (const id of threadQueue.pendingThreads(this.db)) void this.drainQueue(id);
  }

  stopAccepting(): void {
    this.closing = true;
  }

  async shutdown(): Promise<void> {
    this.publicStopAccepting();
    await Promise.allSettled(this.draining.values());
  }

  unqueue(id: string, messageId: string): QueuedMessage[] {
    this.thread(id);
    const message = threadQueue.list(this.db, id).find((message) => message.id === messageId);
    if (message?.state === "delivering") throw new Error("This message is being delivered. Wait for delivery to finish.");
    if (message) threadQueue.update(this.db, message.id, "cancelled");
    this.invalidate(["threads", `thread:${id}`]);
    void this.drainQueue(id);
    return threadQueue.list(this.db, id);
  }

  /** Explicit send-now or recovery; a receipt stays queued until the provider accepts it. */
  async sendQueued(id: string, messageId: string): Promise<QueuedMessage[]> {
    this.rejectRetiredThread(id);
    const thread = this.thread(id);
    if (thread.archivedAt !== null) this.reopen(id);
    const item = threadQueue.list(this.db, id).find((message) => message.id === messageId);
    if (!item) throw new Error("That queued message is gone.");
    if (item.state === "delivering" || this.draining.has(id)) throw new Error("A queued message is being delivered.");
    if (item.state === "interrupted") {
      threadQueue.update(this.db, item.id, "pending");
      await this.drainQueue(id);
      this.invalidate(["threads", `thread:${id}`]);
      return threadQueue.list(this.db, id);
    }
    const live = this.runs.liveRunForThread(id);
    if (!live) throw new Error("The agent is between turns. The message stays queued.");
    // A run between turns takes the message as its next turn; background work it left running carries on.
    if (live.agent !== thread.agent || !this.runs.canDeliver(live.id)) {
      throw new Error(this.runs.steerUnavailableReason(live.id) ?? "The agent cannot take a message right now. It stays queued.");
    }
    const arrived = this.arrive(id);
    const operation = (async () => {
      threadQueue.update(this.db, item.id, "delivering");
      try {
        await this.runs.send(live.id, item.text, { attachments: item.attachments, messageId: item.requestKey });
        threadQueue.update(this.db, item.id, "delivered");
      } catch (error) {
        threadQueue.update(this.db, item.id, "interrupted", error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        arrived();
        this.draining.delete(id);
        this.invalidate(["threads", `thread:${id}`]);
        void Promise.resolve().then(() => this.drainQueue(id));
      }
    })();
    this.draining.set(
      id,
      operation.catch(() => {}),
    );
    await operation;
    return threadQueue.list(this.db, id);
  }

  drainQueue(id: string): Promise<void> {
    const existing = this.draining.get(id);
    if (existing) return existing;
    if (this.closing) return Promise.resolve();
    const next = threadQueue.list(this.db, id)[0];
    const thread = threads.get(this.db, id);
    if (!next || next.state !== "pending" || !thread || thread.archivedAt !== null || this.reservedTaskThreads.has(id) || !this.runs.threadTakesQueued(thread)) return Promise.resolve();
    const operation = (async () => {
      threadQueue.update(this.db, next.id, "delivering");
      try {
        await this.deliver(thread, next.text, "user", next.attachments, { messageId: next.requestKey });
        threadQueue.update(this.db, next.id, "delivered");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        threadQueue.update(this.db, next.id, "interrupted", message);
        this.log.warn(`queued message on thread ${id} failed: ${message}`);
      } finally {
        this.draining.delete(id);
        this.invalidate(["threads", `thread:${id}`]);
        void Promise.resolve().then(() => this.drainQueue(id));
      }
    })();
    this.draining.set(id, operation);
    return operation;
  }

  /** Puts a message into the thread: on the live session when there is one, else on a run that resumes it. */
  async deliver(
    thread: Thread,
    text: string,
    role: "user" | "system",
    attachments: string[] = [],
    { recordPrompt = true, unprompted = false, messageId }: { recordPrompt?: boolean; unprompted?: boolean; messageId?: string } = {},
  ): Promise<void> {
    this.rejectRetiredThread(thread.id);
    const live = this.runs.liveRunForThread(thread.id);
    if (live && live.agent === thread.agent) {
      const arrived = this.arrive(thread.id);
      try {
        await this.runs.send(live.id, text, { role, attachments, recordPrompt, unprompted, messageId });
      } finally {
        arrived();
      }
      return;
    }
    await this.continueThread(thread.id, {
      agent: thread.agent,
      model: thread.model ?? undefined,
      effort: thread.effort ?? undefined,
      fastMode: thread.fastMode,
      mode: thread.mode,
      permissionMode: thread.permissionMode,
      prompt: text,
      attachments,
      promptRole: role,
      recordPrompt,
      unprompted,
      promptMessageId: messageId,
    });
  }

  /**
   * A message from the person into a run: into the running turn when it can take one, else queued for the thread. Either
   * way it brings a resolved thread back, as a queued one does.
   */
  async sendToRun(runId: string, text: string, attachments?: string[], messageId?: string): Promise<void> {
    const threadId = runRepo.get(this.db, runId)?.threadId;
    const arrived = threadId ? this.arrive(threadId) : null;
    try {
      if (threadId) this.reopenForMessage(threadId);
      await this.runs.send(runId, text, { attachments, messageId });
    } catch (error) {
      if (!(error instanceof LiveInputUnavailable) || !threadId) throw error;
      this.queue(threadId, text, attachments ?? [], messageId);
    } finally {
      arrived?.();
    }
  }

  /**
   * A message into a thread from the outside: another thread, or the user relaying between them. Unprompted, it is
   * OpenOrc's own: a nudge the agent reads and the transcript does not show, such as an Orcling waking up, or a message
   * from another Orcling that the transcript shows under its own id. Either way the turn is quiet unless the agent answers.
   * A resolved thread takes none. Unless the person relays it, a thread its project keeps resolved is checked by its age
   * first, so an agent's message is refused there too rather than bringing it back.
   */
  async send(
    id: string,
    text: string,
    from: Thread | null,
    { unprompted = false, record = !unprompted, messageId, origin = "automatic" }: { unprompted?: boolean; record?: boolean; messageId?: string; origin?: MessageOrigin } = {},
  ): Promise<void> {
    const kept = origin === "automatic" && this.staysResolved(id);
    const thread = this.thread(id);
    if (kept || thread.archivedAt) throw new Error("the thread is resolved");
    const body = from ? `${sender(this.db, from)}:\n\n${text}` : text;
    await this.deliver(thread, body, "system", [], { recordPrompt: record, unprompted, ...(messageId ? { messageId } : {}) });
    audit.record(this.db, { actor: messageActor(from, unprompted), action: "thread.message", resourceType: "thread", resourceId: id, metadata: { from: from?.id ?? null } });
  }
}

/**
 * Who a message comes from, as its reader is told. An Orcling writes from its own chat, which no thread can message,
 * so its reader answers in its own thread, where the Orcling reads it.
 */
function sender(db: Db, from: Thread): string {
  const orcling = orclings.forThread(db, from.id);
  if (orcling) return `Message from ${orcling.name}, the person's Orcling. It reads your replies in this thread and can't be messaged back, so answer here`;
  return `Message from the thread "${from.title}" (id ${from.id})`;
}

function messageActor(from: Thread | null, unprompted: boolean): "openorc" | "agent" | "user" {
  if (unprompted) return "openorc";
  return from ? "agent" : "user";
}
