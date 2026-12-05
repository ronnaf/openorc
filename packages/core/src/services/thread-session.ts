import { constants } from "node:fs";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { claudeAccounts, conversation, forkViews, rewinds, runs, threads, type Db, type ForkStart, type ThreadRewind } from "@openorc/db";
import { DEFAULT_CLAUDE_ACCOUNT, isHarnessId, type AgentKind, type Run, type Thread } from "@openorc/protocol";
import type { Logger } from "../transport.js";
import { accountsSeparate, STAYS_ON_ITS_ACCOUNT } from "./claude-account-separation.js";
import { allowsAccount, NO_SWITCHING, NOT_A_PROJECT_ACCOUNT, projectAccountPolicy } from "./project-claude-accounts.js";
import type { RunService, StartRunInput } from "./runs.js";

/** The folder where an account's Claude keeps its login, settings and sessions on this Mac. */
export type ClaudeFolder = (accountId: string) => string;

/**
 * The other Claude account a turn names for its conversation; null when it stays. An Orcling's speaks with its own, and
 * a project that uses only some accounts moves to no other.
 */
export function switchedClaudeAccount(db: Db, thread: Thread, agent: AgentKind, requested: string | undefined): string | null {
  if (agent !== "claude" || !requested || requested === (thread.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT)) return null;
  if (thread.orclingId) throw new Error("An Orcling's conversation runs on the Orcling's Claude account.");
  if (accountsSeparate(db)) throw new Error(STAYS_ON_ITS_ACCOUNT);
  if (!claudeAccounts.get(db, requested).enabled) throw new Error("This Claude account is disabled. Enable it in Settings → Connections.");
  if (!allowsAccount(projectAccountPolicy(db, thread.projectId, NO_SWITCHING), requested)) throw new Error(NOT_A_PROJECT_ACCOUNT);
  return requested;
}

interface ThreadSessionDependencies {
  db: Db;
  runs: Pick<RunService, "liveRunForThread" | "threadActivity" | "closeAndWait" | "validateFastMode" | "rewindCut">;
  handoffFor(thread: Thread, own: Run[], agent: AgentKind, fresh: boolean | undefined): string | undefined;
  log: Pick<Logger, "warn">;
  claudeFolder?: ClaudeFolder | undefined;
}

/** How a conversation's next run picks up its provider session. */
export class ThreadSessions {
  constructor(private readonly deps: ThreadSessionDependencies) {}

  /** The conversation goes on with another Claude account from its next message. Its idle process, on the old one, closes now. */
  async switchAccount(thread: Thread, requested: string): Promise<Thread> {
    const account = switchedClaudeAccount(this.deps.db, thread, thread.agent, requested);
    if (!account) return thread;
    await this.deps.runs.validateFastMode(thread.agent, thread.model ?? undefined, thread.fastMode, undefined, undefined, account);
    await this.closeIdle(thread);
    return threads.update(this.deps.db, thread.id, { claudeAccountId: account });
  }

  /**
   * Closes the conversation's idle process, then says how the next run picks up its session. A conversation that went
   * on with another Claude account takes its newest session along: Claude resumes the copy, or starts over with a
   * handoff when there is none to carry. A rewound branch that starts a fresh session gets a handoff of what still shows.
   */
  async next(thread: Thread, own: Run[], agent: AgentKind, fresh: boolean | undefined, account: string | null): Promise<Pick<StartRunInput, "resume" | "resumeFrom" | "handoff">> {
    await this.closeIdle(thread);
    if (account) thread = threads.update(this.deps.db, thread.id, { claudeAccountId: account });
    const rewound = fresh ? null : await this.rewoundStart(thread, own, agent);
    if (rewound?.resumeFrom) return rewound;
    const moved = !rewound && agent === "claude" && !thread.orclingId ? movedSession(thread, own) : null;
    const carried = moved && !fresh ? await this.carry(thread, moved) : null;
    if (carried) return { resume: false, resumeFrom: carried };
    const restart = Boolean(fresh || moved || rewound);
    const handoff = this.deps.handoffFor(thread, own, agent, restart);
    return { resume: !restart, ...(restart ? {} : ((await this.forkSource(thread, agent)) ?? {})), ...(handoff ? { handoff } : {}) };
  }

  private async closeIdle(thread: Thread): Promise<void> {
    const service = this.deps.runs;
    const previous = service.liveRunForThread(thread.id);
    if (!previous) return;
    if (service.threadActivity(thread.id) !== "idle") throw new Error("Wait for the current turn to finish before changing its session settings.");
    await service.closeAndWait(previous.id);
  }

  /**
   * A fork's first run continues its parent's session, as the parent had it when the fork was made, as a new one; the
   * parent keeps its own history. A rewound parent is forked from the branch it showed then. A fork on another Claude
   * account than its parent's, as its project's default once the project stopped using the parent's, takes a copy of
   * the parent's newest session along.
   */
  private async forkSource(thread: Thread, agent: AgentKind): Promise<ForkSource | null> {
    const { db } = this.deps;
    if (!thread.forkedFromId || runs.lastSession(db, { threadId: thread.id }, agent, null, thread.claudeAccountId ?? undefined)) return null;
    const start = agent === "claude" ? forkViews.get(db, thread.id)?.start : null;
    if (start && "fresh" in start) return this.freshFork(thread, agent);
    if (start) {
      const from = await this.onAccount(thread, runs.listForThread(db, thread.forkedFromId), { ...start, fork: true });
      return from ? this.atForkPoint(thread, agent, from) : null;
    }
    const until = thread.createdAt;
    const parentSession = runs.lastSession(db, { threadId: thread.forkedFromId }, agent, null, thread.claudeAccountId ?? undefined, { until });
    if (parentSession) return this.atForkPoint(thread, agent, { sessionId: parentSession, fork: true });
    if (agent !== "claude") return null;
    const moved = movedSession(
      thread,
      runs.listForThread(db, thread.forkedFromId).filter((run) => !run.orclingId && run.startedAt <= until),
    );
    const carried = moved ? await this.carry(thread, moved) : null;
    return carried ? this.atForkPoint(thread, agent, carried) : null;
  }

  /** A fork whose Claude starts afresh is handed what it shows of its parent's conversation. */
  private freshFork(thread: Thread, agent: AgentKind): ForkSource | null {
    const parents = conversation(this.deps.db, thread.id).flatMap(({ run }) => (run.threadId === thread.id ? [] : [run]));
    const handoff = this.deps.handoffFor(thread, parents, agent, true);
    return handoff ? { handoff } : null;
  }

  /**
   * A fork carries its parent's session on only as far as the fork shows it: when the parent went on in that session
   * after the fork was made, the fork's copy is cut above the first message the fork doesn't show. One that can't be
   * cut there goes on whole, as forks did before. A thread that follows its parent's conversation, as a task's does,
   * takes the session whole.
   */
  private async atForkPoint(thread: Thread, agent: AgentKind, from: ResumeFrom): Promise<ForkSource | null> {
    const { db, claudeFolder } = this.deps;
    if (from.at || !thread.forkedAtRunId) return { resumeFrom: from };
    const unshown = forkViews.firstUnshownMessage(db, thread.id, from.sessionId);
    const run = unshown ? runs.get(db, unshown.runId) : null;
    if (!unshown || !run || !claudeFolder || !isHarnessId(run.agent)) return { resumeFrom: from };
    const folder = claudeFolder(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT);
    const point = await this.deps.runs.rewindCut(run.agent, { folder, sessionId: from.sessionId, messageId: unshown.messageId, text: unshown.text })?.catch((e: unknown) => {
      this.deps.log.warn(`thread ${thread.id}: its Claude session goes on whole, past where it was forked: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    if (!point) return { resumeFrom: from };
    return "at" in point ? { resumeFrom: { ...from, at: point.at } } : this.freshFork(thread, agent);
  }

  /** Where a rewound branch carries on, its session carried to the conversation's account; one that can't be carried starts afresh. */
  private async rewoundStart(thread: Thread, own: Run[], agent: AgentKind): Promise<SessionStart | null> {
    const start = rewindStart(this.deps.db, thread, agent);
    if (!start?.resumeFrom) return start;
    const from = await this.onAccount(thread, own, start.resumeFrom);
    return from ? { resume: false, resumeFrom: from } : { resume: false };
  }

  /**
   * A session a rewind or a fork goes back to, recorded by one of `holders` on another Claude account than the
   * conversation's now, goes along to that account first, as a fork, as the newest session does on a switch. Null when
   * it can't be carried.
   */
  private async onAccount(thread: Thread, holders: Run[], from: NonNullable<StartRunInput["resumeFrom"]>): Promise<NonNullable<StartRunInput["resumeFrom"]> | null> {
    const holder = holders.findLast((run) => run.externalSessionId === from.sessionId);
    const recorded = holder?.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT;
    if (!holder || recorded === (thread.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT)) return from;
    return (await this.carry(thread, { sessionId: from.sessionId, from: recorded })) ? { ...from, fork: true } : null;
  }

  /** A Claude session the conversation carries on from, made on another account, copied into its account's folder to resume there as a fork. */
  private async carry(thread: Thread, moved: MovedSession): Promise<{ sessionId: string; fork: true } | null> {
    const { claudeFolder } = this.deps;
    if (!claudeFolder) return null;
    try {
      return (await copySession(claudeFolder(moved.from), claudeFolder(thread.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT), moved.sessionId)) ? { sessionId: moved.sessionId, fork: true } : null;
    } catch (e) {
      this.deps.log.warn(`thread ${thread.id}: its Claude session stayed with the previous account: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}

/**
 * The Claude session the branch a conversation shows now carries on in, once a run on it recorded one: since the
 * latest rewind, undo or redo, or ever when there is none. Null while the branch has none of its own yet. A session on
 * another account still counts: the branch carries it over to the conversation's account rather than lose it.
 */
export function shownBranchSession(db: Db, thread: Thread): string | null {
  const since = rewinds.latest(db, thread.id)?.branchSince ?? 0;
  return runs.lastSession(db, { threadId: thread.id }, "claude", thread.orclingId ?? null, undefined, { since, anyAccount: true });
}

type SessionStart = Pick<StartRunInput, "resume" | "resumeFrom">;
type ResumeFrom = NonNullable<StartRunInput["resumeFrom"]>;
type ForkSource = Pick<StartRunInput, "resumeFrom" | "handoff">;

/**
 * Where a fork made now carries on the branch a rewound conversation shows: a fork of its session, or of where its cut
 * starts, or a fresh session. Null for a conversation never rewound, whose fork carries on its newest session.
 */
export function forkStart(db: Db, parent: Thread): ForkStart | null {
  if (!rewinds.latest(db, parent.id)) return null;
  const session = shownBranchSession(db, parent);
  if (session) return { sessionId: session };
  const from = rewindStart(db, parent)?.resumeFrom;
  if (!from) return { fresh: true };
  return { sessionId: from.sessionId, ...(from.at ? { at: from.at } : {}) };
}

/**
 * The Claude session the branch a conversation shows carries on in, for a move that takes it along: its own, or the one
 * an undo or redo goes back to. Null while a rewound branch has none of its own, since Claude would have to cut one.
 */
export function shownSession(db: Db, thread: Thread): string | null {
  const start = rewindStart(db, thread);
  if (!start) return shownBranchSession(db, thread);
  return start.resumeFrom && !start.resumeFrom.fork ? start.resumeFrom.sessionId : null;
}

/** After a rewind, undo or redo, the shown branch's first Claude run picks up the session the rewind keeps for it. */
function rewindStart(db: Db, thread: Thread, agent: AgentKind = "claude"): SessionStart | null {
  if (agent !== "claude") return null;
  const all = rewinds.list(db, thread.id);
  if (!all.length || shownBranchSession(db, thread)) return null;
  return branchStart(all, all.length - 1);
}

/**
 * Where a rewind's shown branch carries on. An original branch without a session of its own was itself a rewound branch
 * with none yet when the rewind was made, so it carries on as the rewind before it says.
 */
function branchStart(all: ThreadRewind[], index: number): SessionStart {
  const rewind = all[index]!;
  if (rewind.branch === "original") {
    if (rewind.originalSession) return { resume: false, resumeFrom: { sessionId: rewind.originalSession, fork: false } };
    return index > 0 ? branchStart(all, index - 1) : { resume: false };
  }
  if (rewind.rewoundSession) return { resume: false, resumeFrom: { sessionId: rewind.rewoundSession, fork: false } };
  if (rewind.forkFromSession && rewind.forkAt) return { resume: false, resumeFrom: { sessionId: rewind.forkFromSession, fork: true, at: rewind.forkAt } };
  return { resume: false };
}

type MovedSession = { sessionId: string; from: string };

/** The conversation's newest Claude session when it ran on another account than the conversation's now. */
function movedSession(thread: Thread, own: Run[]): MovedSession | null {
  const newest = own.findLast((run) => run.agent === "claude" && run.externalSessionId);
  const from = newest?.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT;
  if (!newest?.externalSessionId || from === (thread.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT)) return null;
  return { sessionId: newest.externalSessionId, from };
}

/** Claude Code keeps a session at `<folder>/projects/<the folder it ran in>/<id>.jsonl`; the copy goes to the same place. */
async function copySession(from: string, to: string, sessionId: string): Promise<boolean> {
  const projects = path.join(from, "projects");
  for (const folder of await readdir(projects).catch(() => [] as string[])) {
    const file = path.join(projects, folder, `${sessionId}.jsonl`);
    if (!(await isFile(file))) continue;
    const target = path.join(to, "projects", folder, `${sessionId}.jsonl`);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    // A clone where the disk can make one: a long session runs to tens of megabytes.
    await copyFile(file, target, constants.COPYFILE_FICLONE);
    return true;
  }
  return false;
}

function isFile(file: string): Promise<boolean> {
  return stat(file).then(
    (entry) => entry.isFile(),
    () => false,
  );
}
