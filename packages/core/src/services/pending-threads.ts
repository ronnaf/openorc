import { randomUUID } from "node:crypto";
import { runs, threads, type Db } from "@openorc/db";
import { THREAD_EXISTS, ownerRoute, type RpcMethod, type RpcRequest, type Thread } from "@openorc/protocol";

/**
 * Threads whose start named their id, from the moment the start reaches the Mac until it ends. The window or phone that
 * made the id shows the thread from what it sent meanwhile, so its calls about the thread can come before the thread
 * does: they wait here, and find it as the start left it, its first turn under way, never missing or half made.
 */
export class PendingThreads {
  private readonly pending = new Map<string, Promise<void>>();

  /** Answers a call once the start of the thread it names has ended; a start that names its thread's id is one. */
  async hold<T>(request: RpcRequest, answer: () => Promise<T>): Promise<T> {
    const ended = this.expect(request);
    try {
      await this.until(request);
      return await answer();
    } finally {
      ended();
    }
  }

  private expect(request: RpcRequest): () => void {
    const id = request.method === "threads.start" ? (request.params as { id?: unknown } | undefined)?.id : undefined;
    if (typeof id !== "string" || this.pending.has(id)) return () => {};
    let end = () => {};
    this.pending.set(id, new Promise<void>((resolve) => (end = resolve)));
    return () => {
      this.pending.delete(id);
      end();
    };
  }

  private until(request: RpcRequest): Promise<void> | undefined {
    if (!this.pending.size) return undefined;
    const route = ownerRoute(request.method as RpcMethod);
    if (route?.by !== "owner" && route?.by !== "merge") return undefined;
    const id = route.thread?.((request.params ?? {}) as never);
    return typeof id === "string" ? this.pending.get(id) : undefined;
  }
}

/**
 * The thread a start is of: the id its owner chose, or a new one. `leftover` is the thread an earlier try of the same
 * start made and never started, cut off before its first turn as a quit while its worktree is set up cuts it off. The
 * start takes that thread over, so its first message is sent once. A thread that has a turn, is being started now
 * (`starting`), or is not the project's own bare thread refuses the start.
 */
export function startedThread(db: Db, chosen: string | undefined, projectId: string, starting: (threadId: string) => boolean): { id: string; leftover: Thread | null } {
  const held = chosen ? threads.get(db, chosen) : null;
  if (!held) return { id: chosen ?? randomUUID(), leftover: null };
  const bare = held.projectId === projectId && !held.forkedFromId && !held.importedFrom && !held.archivedAt && runs.listForThread(db, held.id).length === 0;
  if (!bare || starting(held.id)) throw new Error(THREAD_EXISTS);
  return { id: held.id, leftover: held };
}
