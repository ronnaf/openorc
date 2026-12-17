import type { RewindCut } from "@openorc/agents";
import { claudeAccounts, forkViews, rewinds, runs, threads, type Db, type ForkStart, type ThreadRewind } from "@openorc/db";
import { DEFAULT_CLAUDE_ACCOUNT, harnessCatalog, harnessName, isHarnessId, rewindUnavailable, type AgentKind, type Orcling, type Run, type Thread } from "@openorc/protocol";
import type { Logger } from "../transport.js";
import { accountsSeparate, STAYS_ON_ITS_ACCOUNT } from "./claude-account-separation.js";
import { copySession } from "./claude-account-sessions.js";
import { allowsAccount, NO_SWITCHING, NOT_A_PROJECT_ACCOUNT, projectAccountPolicy } from "./project-claude-accounts.js";
import type { RunService, StartRunInput } from "./runs.js";

/**
 * The folder where an account's Claude keeps its login, settings and sessions on this Mac. Asked with a session a run
 * on the account recorded, the folder that keeps that session: another account's, once this one was removed and the
 * session went on with its conversation.
 */
export type ClaudeFolder = (accountId: string, sessionId?: string) => string;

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
   * handoff when there is none to carry. A run that starts a fresh session, as a rewound branch or a fork may, gets a
   * handoff of all the conversation shows.
   */
  async next(thread: Thread, own: Run[], agent: AgentKind, fresh: boolean | undefined, account: string | null): Promise<Pick<StartRunInput, "resume" | "resumeFrom" | "handoff">> {
    await this.closeIdle(thread);
    if (account) thread = threads.update(this.deps.db, thread.id, { claudeAccountId: account });
    const start = await this.pickUp(thread, own, agent, fresh);
    if ("session" in start) return start.session;
    const handoff = this.deps.handoffFor(thread, own, agent, start.restart);
    return { resume: !start.restart, ...(start.resumeFrom ? { resumeFrom: start.resumeFrom } : {}), ...(handoff ? { handoff } : {}) };
  }

  /**
   * Where the next run picks up: the session a rewind keeps for the branch shown, or the newest one carried over from
   * another account, as it is; otherwise whether it starts over, and the parent's session a fork's first run carries on.
   */
  private async pickUp(thread: Thread, own: Run[], agent: AgentKind, fresh: boolean | undefined): Promise<{ session: SessionStart } | { restart: boolean; resumeFrom?: ResumeFrom }> {
    const rewound = fresh ? null : await this.rewoundStart(thread, own, agent);
    if (rewound?.resumeFrom) return { session: rewound };
    const moved = !rewound && agent === "claude" && !thread.orclingId ? movedSession(thread, own) : null;
    const carried = moved && !fresh ? await this.carry(thread, moved) : null;
    if (carried) return { session: { resume: false, resumeFrom: carried } };
    if (fresh || moved || rewound) return { restart: true };
    const forked = await this.forkSource(thread, agent);
    return forked && "resumeFrom" in forked ? { restart: false, resumeFrom: forked.resumeFrom } : { restart: forked !== null };
  }

  /** Closes the live process, the conversation's own agent's or an @-mentioned Orcling's, and says how its own agent's next run picks up its session. */
  own(thread: Thread): Promise<Pick<StartRunInput, "resume" | "resumeFrom" | "handoff">> {
    const own = runs.listForThread(this.deps.db, thread.id).filter((run) => (run.orclingId ?? null) === (thread.orclingId ?? null));
    return this.next(thread, own, thread.agent, undefined, null);
  }

  /**
   * How an @-mentioned Orcling picks up its session in a conversation that isn't its own, as the conversation's own
   * Claude does: the session of its newest run there that the conversation still shows, so the branch an undo or redo
   * brings back brings its session back too. Until it speaks on the branch shown since the latest rewind, undo or redo,
   * it carries on in a copy when its agent can fork one, so the other branch keeps the session as it was, and a rewind
   * that set aside a question it was asked later in that session cuts the copy above that question. A session that
   * can't be cut there starts `afresh`, so the Orcling needs telling what the conversation shows of it.
   */
  async guest(thread: Thread, orcling: Pick<Orcling, "id" | "claudeAccountId">, agent: AgentKind): Promise<GuestStart> {
    const { db } = this.deps;
    const hidden = rewinds.rewoundRuns(db, thread.id);
    const since = rewinds.latest(db, thread.id)?.branchSince ?? 0;
    const onAccount = (run: Run) => agent !== "claude" || (run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT) === orcling.claudeAccountId;
    const newest = runs.listForThread(db, thread.id).findLast((run) => run.orclingId === orcling.id && run.agent === agent && run.externalSessionId && !hidden.has(run.id) && onAccount(run));
    if (!newest?.externalSessionId) return { resume: false };
    const from = { sessionId: newest.externalSessionId, fork: isHarnessId(agent) && harnessCatalog[agent].forks && newest.startedAt < since };
    const end = forkViews.firstUnshownMessage(db, thread.id, from.sessionId);
    if (!end) return { resume: false, resumeFrom: from };
    const cut = await this.cutAt(from.sessionId, end);
    if (cut && typeof cut !== "string" && "at" in cut) return { resume: false, resumeFrom: { ...from, fork: true, at: cut.at } };
    this.deps.log.warn(
      `thread ${thread.id}: an Orcling's ${harnessName(agent)} session starts afresh, since it can't be cut above a question a rewind set aside${typeof cut === "string" ? `: ${cut}` : ""}`,
    );
    return { resume: false, afresh: true };
  }

  /**
   * Fixes what a fork made now shows of `parent`, and where its Claude carries on a rewound parent's branch. A turn
   * Claude is still working on shows only up to the message that started it, as Claude's desktop app forks one.
   */
  recordFork(forkId: string, parent: Thread): void {
    const { db } = this.deps;
    forkViews.record(db, forkId, parent.id, forkStart(db, parent), rewindUnavailable(parent.agent) ? undefined : this.workingRun(parent));
  }

  /**
   * The run `parent`'s agent is working in now: its live run while the thread isn't idle, or its newest run while that
   * is still starting, its prompt recorded and its process not live yet. Undefined between turns.
   */
  workingRun(parent: Thread): string | undefined {
    const { db, runs: service } = this.deps;
    const live = service.liveRunForThread(parent.id);
    const newest = runs.listForThread(db, parent.id).at(-1);
    if (newest?.state === "starting" && newest.id !== live?.id) return newest.id;
    return service.threadActivity(parent.id) === "idle" ? undefined : live?.id;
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
   * parent keeps its own history. A rewound parent is forked from the branch it showed then, or, when that branch has
   * no session to go on in, afresh. A fork on another Claude account than its parent's, as its project's default once
   * the project stopped using the parent's, takes a copy of the parent's newest session along.
   */
  private async forkSource(thread: Thread, agent: AgentKind): Promise<ForkSource | null> {
    const { db } = this.deps;
    if (!thread.forkedFromId || runs.lastSession(db, { threadId: thread.id }, agent, null, thread.claudeAccountId ?? undefined)) return null;
    const start = agent === "claude" ? forkViews.get(db, thread.id)?.start : null;
    if (start && "fresh" in start) return { fresh: true };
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

  /**
   * A fork carries its parent's session on only as far as the fork shows it. One made while Claude worked keeps the
   * message Claude was answering and nothing after it. Otherwise, or when that message isn't in the session, as a notice
   * Claude never got isn't, and the parent went on in that session after the fork was made, the fork's copy is cut above
   * the first message the fork doesn't show, or starts afresh when the session holds nothing above it. One that can't
   * be cut there goes on whole, as forks did before. A thread that follows its parent's conversation, as a task's does,
   * takes the session whole.
   */
  private async atForkPoint(thread: Thread, agent: AgentKind, from: ResumeFrom): Promise<ForkSource> {
    const { db } = this.deps;
    if (from.at || !thread.forkedAtRunId) return { resumeFrom: from };
    const goesOn = (past: string) => this.deps.log.warn(`thread ${thread.id}: its ${harnessName(agent)} session goes on ${past}`);
    const open = forkViews.openTurn(db, thread.id, from.sessionId);
    const kept = open?.prompt ? await this.cutAt(from.sessionId, { runId: open.runId, ...open.prompt, keep: true }) : null;
    if (open && !open.prompt) goesOn("past the turn it was forked in, which started with no message to cut after: one Claude took up on its own, or one a task's report started");
    if (typeof kept === "string") goesOn(`past the turn it was forked in, which it can't be cut after: ${kept}`);
    const end = kept && typeof kept !== "string" ? null : forkViews.firstUnshownMessage(db, thread.id, from.sessionId);
    const above = end ? await this.cutAt(from.sessionId, end) : null;
    if (typeof above === "string") goesOn(`whole, past where it was forked: ${above}`);
    const point = [kept, above].find((cut): cut is RewindCut => typeof cut === "object" && cut !== null);
    if (!point) return { resumeFrom: from };
    return "at" in point ? { resumeFrom: { ...from, at: point.at } } : { fresh: true };
  }

  /** Where a fork's copy of session `sessionId` is cut at a message of run `runId`: the cut, why it can't be, or null when there's no agent to ask. */
  private async cutAt(sessionId: string, end: { runId: string; messageId: string; text: string; keep?: true }): Promise<RewindCut | string | null> {
    const { db, claudeFolder } = this.deps;
    const { runId, ...message } = end;
    const run = runs.get(db, runId);
    if (!run || !claudeFolder || !isHarnessId(run.agent)) return null;
    const folder = claudeFolder(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT, sessionId);
    const cut = this.deps.runs.rewindCut(run.agent, { folder, sessionId, ...message });
    if (!cut) return `${harnessName(run.agent)} sessions can't be cut at a message.`;
    return cut.catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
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
      const from = claudeFolder(moved.from, moved.sessionId);
      return (await copySession(from, claudeFolder(thread.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT), moved.sessionId)) ? { sessionId: moved.sessionId, fork: true } : null;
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
/** Where an @-mentioned Orcling picks up its session; `afresh` when it lost one the conversation still shows. */
type GuestStart = SessionStart & { afresh?: true };
type ResumeFrom = NonNullable<StartRunInput["resumeFrom"]>;
/** Where a fork's first run carries on: a fork of its parent's session, or a fresh one handed what the fork shows. */
type ForkSource = { resumeFrom: ResumeFrom } | { fresh: true };

/**
 * Where a fork made now carries on the branch a rewound conversation shows: a fork of its session, or of where its cut
 * starts, or a fresh session. Null for a conversation never rewound, whose fork carries on its newest session.
 */
function forkStart(db: Db, parent: Thread): ForkStart | null {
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
  return start.resumeFrom && !start.resumeFrom.at ? start.resumeFrom.sessionId : null;
}

/** After a rewind, undo or redo, the shown branch's first Claude run picks up the session the rewind keeps for it. */
function rewindStart(db: Db, thread: Thread, agent: AgentKind = "claude"): SessionStart | null {
  if (agent !== "claude") return null;
  const all = rewinds.list(db, thread.id);
  if (!all.length || shownBranchSession(db, thread)) return null;
  return branchStart(all, all.length - 1);
}

/**
 * Where a rewind's shown branch carries on. The original branch carries on in a copy of its session, never in the
 * session itself: the rewound branch starts from that session where the rewind cut it, and a compaction there would
 * take every line before it out of Claude's reach. An original branch without a session of its own was itself a
 * rewound branch with none yet when the rewind was made, so it carries on as the rewind before it says.
 */
function branchStart(all: ThreadRewind[], index: number): SessionStart {
  const rewind = all[index]!;
  if (rewind.branch === "original") {
    if (rewind.originalSession) return { resume: false, resumeFrom: { sessionId: rewind.originalSession, fork: true } };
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
