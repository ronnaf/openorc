import type { StartRunInput } from "./run-types.js";

/** What a start goes by while it is under way: its comment, thread or task takes one at a time. */
export function startKey(input: StartRunInput): string {
  if (input.scope.comment) return `comment:${input.scope.comment.id}`;
  if (input.scope.thread) return `thread:${input.scope.thread.id}`;
  return `task:${input.scope.task.id}`;
}

/** The starts under way that have no live process yet, by what each is of, by thread and by Claude account. */
export class RunStarts {
  /** The runs starting, each by its `startKey`. */
  readonly keys = new Set<string>();
  /** Threads a start or a next turn is under way on before its run is asked for, by how many. */
  private readonly held = new Map<string, number>();
  private readonly accounts = new Map<string, number>();

  constructor(private readonly invalidate: (keys: string[]) => void) {}

  /** A start on the thread that has no live process yet: one held from before its run is asked for, or its run starting. */
  onThread(threadId: string): boolean {
    return this.held.has(threadId) || this.keys.has(`thread:${threadId}`);
  }

  /** Counts the thread as starting until the returned release runs. Releasing again does nothing. */
  hold(threadId: string): () => void {
    const keys = ["threads", `thread:${threadId}`];
    this.held.set(threadId, (this.held.get(threadId) ?? 0) + 1);
    this.invalidate(keys);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(threadId) ?? 1) - 1;
      if (left) this.held.set(threadId, left);
      else this.held.delete(threadId);
      this.invalidate(keys);
    };
  }

  /** Whether a Claude run is starting on the account. */
  onAccount(id: string): boolean {
    return (this.accounts.get(id) ?? 0) > 0;
  }

  /** Counts a Claude run's start on its account until the returned release runs. */
  trackAccount(input: StartRunInput): () => void {
    const id = input.agent === "claude" ? input.claudeAccountId : null;
    if (!id) return () => {};
    this.accounts.set(id, (this.accounts.get(id) ?? 0) + 1);
    return () => {
      const remaining = (this.accounts.get(id) ?? 1) - 1;
      if (remaining) this.accounts.set(id, remaining);
      else this.accounts.delete(id);
    };
  }
}
