import { audit, orclingGroups, orclings, projects, threads, type Db } from "@openorc/db";
import { isSubagentThread, projectThreadPrefs, resolvedBefore, type Thread } from "@openorc/protocol";

/** Who a message or a run is from: the person, who wrote it, or work they did not write, such as an agent's or an automation's. */
export type MessageOrigin = "person" | "automatic";

export interface KeepResolvedContext {
  /** Approvals and questions waiting on the person: a tree with one is never resolved by its age. */
  pending: () => readonly { threadId: string | null }[];
  invalidate: (keys: string[]) => void;
  now?: number;
}

/**
 * Whether work the person did not write must leave a thread in Resolved. Only a project that keeps resolved threads
 * resolved asks for it, for a thread put there, or one its sidebar files there by age. The sidebar decides age alone, so
 * such a thread is put there for real first, by the same rule, and the work that follows cannot bring it back.
 * It runs on busy paths, such as each update of a helper, so the project's setting is read first: in a project that does
 * not ask for it, this is two reads, and the tree is read only for a conversation quiet since before yesterday.
 */
export function staysResolved(db: Db, threadId: string, { pending, invalidate, now = Date.now() }: KeepResolvedContext): boolean {
  const thread = threads.get(db, threadId);
  const prefs = projectThreadPrefs(thread ? projects.get(db, thread.projectId)?.settings : null);
  if (!thread || !prefs.keepResolved) return false;
  const owner = conversationOf(db, thread);
  if (owner.archivedAt !== null) return true;
  const before = resolvedBefore(now);
  if (!prefs.autoResolve || thread.lastActivityAt >= before || owner.lastActivityAt >= before) return false;
  const root = listedRoot(db, owner);
  const tree = root && quietTree(db, root, before, now, pending);
  if (!root || !tree) return false;
  // Only the tree the sidebar files there: one started under a thread resolved on its own stands apart in the list, by its own age.
  db.transaction(() => {
    for (const id of threads.resolvingWith(db, root.id, now)) if (tree.has(id)) threads.update(db, id, { archivedAt: now });
  });
  audit.record(db, { actor: "openorc", action: "thread.archive", resourceType: "thread", resourceId: root.id, metadata: { archived: true, byAge: true } });
  invalidate(["threads", `thread:${root.id}`]);
  // A pinned or snoozed thread under the root keeps out of Resolved, and now stands on its own.
  return threads.get(db, owner.id)?.archivedAt != null;
}

/** The conversation a helper works for. Any other thread is its own. */
function conversationOf(db: Db, thread: Thread): Thread {
  const seen = new Set<string>();
  let owner = thread;
  while (isSubagentThread(owner) && owner.parentThreadId && !seen.has(owner.id)) {
    seen.add(owner.id);
    const parent = threads.get(db, owner.parentThreadId);
    if (!parent) break;
    owner = parent;
  }
  return owner;
}

/**
 * The root a conversation is listed under: up through the conversations it was started from, as far as one that is
 * resolved or an Orcling's chat, which leaves the one below it standing alone. Null for an Orcling's chat, which no
 * list shows.
 */
function listedRoot(db: Db, owner: Thread): Thread | null {
  const seen = new Set([owner.id]);
  let root = owner;
  for (;;) {
    const above = root.parentThreadId ? threads.get(db, root.parentThreadId) : null;
    const parent = above ? conversationOf(db, above) : null;
    if (!parent || parent.archivedAt !== null || seen.has(parent.id) || orclingChat(db, parent.id)) break;
    seen.add(parent.id);
    root = parent;
  }
  return orclingChat(db, root.id) ? null : root;
}

function orclingChat(db: Db, threadId: string): boolean {
  return Boolean(orclings.forThread(db, threadId) ?? orclingGroups.get(db, threadId));
}

/**
 * The root's tree, when it meets the sidebar's rule: quiet everywhere since before yesterday, and not pinned, snoozed or
 * waiting on the person. Null when it does not.
 */
function quietTree(db: Db, root: Thread, before: number, now: number, pending: KeepResolvedContext["pending"]): Set<string> | null {
  if (root.pinnedAt !== null || (root.snoozedUntil !== null && root.snoozedUntil > now) || root.lastActivityAt >= before) return null;
  const tree = threads.tree(db, root.id);
  if (tree.latest >= before) return null;
  const ids = new Set(tree.ids);
  return pending().some((approval) => approval.threadId !== null && ids.has(approval.threadId)) ? null : ids;
}
