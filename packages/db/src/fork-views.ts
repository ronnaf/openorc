import type { Run, Thread } from "@openorc/protocol";
import type { Db } from "./database.js";
import { runs, threads } from "./repos.js";
import { retiredTeams } from "./retired-teams.js";
import { newestEvent, rewinds, shownEvent } from "./rewinds.js";

/** Where a fork of a rewound conversation carries on: a fork of the session its parent showed, cut at `at` when given, or a fresh one. */
export type ForkStart = { fresh: true } | { sessionId: string; at?: string };

/** What a fork shows of a run it carries from its parent, fixed when the fork was made: the run's events up to `through`, less those in `hidden`. */
export interface RunView {
  runId: string;
  /** The run's newest event when the fork was made. What the parent says in it later never joins the fork. */
  through: number;
  /** The event ids the parent's rewinds had left out when the fork was made, as inclusive ranges. */
  hidden: [number, number][];
}

/** A run of a conversation, and how the conversation shows it: as a fork fixed it, or, when null, as the run's own thread shows it now. */
export interface ConversationRun {
  run: Run;
  view: RunView | null;
}

const WHOLE = Number.MAX_SAFE_INTEGER;
const BODY = "COALESCE(a.content, e.payload)";

/**
 * The runs a conversation is made of, oldest first, and how it shows each: those it carries from the conversation it
 * was forked from, then its own, less those its rewinds emptied.
 */
export function conversation(db: Db, threadId: string): ConversationRun[] {
  return runsOf(db, threadId, false);
}

/** `beforeRewinds` keeps the thread's own runs its rewinds emptied, for a fork made before there were any. */
function runsOf(db: Db, threadId: string, beforeRewinds: boolean): ConversationRun[] {
  const thread = threads.get(db, threadId);
  if (!thread || retiredTeams.isHidden(db, threadId)) return [];
  const rewound = beforeRewinds ? new Set<string>() : rewinds.rewoundRuns(db, threadId);
  const own = runs.listForThread(db, threadId).flatMap((run) => (rewound.has(run.id) ? [] : [{ run, view: null }]));
  const parent = thread.forkedFromId;
  if (!parent || !threads.get(db, parent) || retiredTeams.isHidden(db, parent)) return own;
  return [...carried(db, thread, parent), ...own];
}

function carried(db: Db, thread: Thread, parent: string): ConversationRun[] {
  const stored = forkViews.get(db, thread.id);
  if (stored)
    return stored.runs.flatMap((view) => {
      const run = runs.get(db, view.runId);
      return run ? [{ run, view }] : [];
    });
  // A thread that goes on from its parent's conversation as the parent shows it now, as a task's thread does from its creator's.
  if (!thread.forkedAtRunId) return runsOf(db, parent, false).map(({ run }) => ({ run, view: null }));
  return olderFork(db, thread, parent);
}

/**
 * A fork made before forks kept their view: its parent's conversation up to the run it was made at, as the parent
 * showed it then. There were no rewinds yet, so none applies, and that run ends where it had got to.
 */
function olderFork(db: Db, fork: Thread, parent: string): ConversationRun[] {
  const then = runsOf(db, parent, true);
  const cut = then.findIndex(({ run }) => run.id === fork.forkedAtRunId);
  return (cut < 0 ? then : then.slice(0, cut + 1)).map(({ run, view }) => ({
    run,
    view: view ?? { runId: run.id, through: run.id === fork.forkedAtRunId ? newestBefore(db, run.id, fork.createdAt) : WHOLE, hidden: [] },
  }));
}

function newestBefore(db: Db, runId: string, ts: number): number {
  return (db.stmt("SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE run_id = ? AND ts <= ?").get(runId, ts) as { id: number }).id;
}

/** How `viewer` shows a run: null when as the run's own thread does, as for the viewer's own runs, or when no viewer is named. */
export function runView(db: Db, viewer: string | undefined, runId: string): RunView | null {
  if (!viewer || runs.get(db, runId)?.threadId === viewer) return null;
  return conversation(db, viewer).find(({ run }) => run.id === runId)?.view ?? null;
}

/** SQL true for an event `e` the conversation shows of its run, with its parameters: by the run's own rewinds, or as a fork fixed it. */
export function shownIn(view: RunView | null): { sql: string; params: number[] } {
  if (!view) return { sql: shownEvent("e.id", "e.run_id"), params: [] };
  return { sql: ["e.id <= ?", ...view.hidden.map(() => "NOT (e.id BETWEEN ? AND ?)")].join(" AND "), params: [view.through, ...view.hidden.flat()] };
}

const shows = (view: RunView, eventId: number) => eventId <= view.through && !view.hidden.some(([from, to]) => eventId >= from && eventId <= to);

/** What a fork shows of the conversation it was made from, fixed when it was made so the parent's later rewinds and turns leave it be. */
export const forkViews = {
  /** Fixes what the fork shows: each run of the parent's conversation as the parent shows it now. */
  record(db: Db, forkId: string, parentId: string, start: ForkStart | null): void {
    const newest = newestEvent(db);
    const hidden = new Map<string, [number, number][]>();
    const hiddenIn = (threadId: string) => hidden.get(threadId) ?? hidden.set(threadId, rewinds.hiddenRanges(db, threadId)).get(threadId)!;
    const shown = conversation(db, parentId).map(({ run, view }): RunView =>
      view ? { ...view, through: Math.min(view.through, newest) } : { runId: run.id, through: newest, hidden: run.threadId ? hiddenIn(run.threadId) : [] },
    );
    db.stmt("INSERT INTO thread_fork_views (thread_id, runs, start) VALUES (?, ?, ?)").run(forkId, JSON.stringify(shown), start ? JSON.stringify(start) : null);
  },

  /** The parent's runs the fork shows, oldest first, and where a fork of a rewound parent carries on. Null for a fork made before forks kept this. */
  get(db: Db, threadId: string): { runs: RunView[]; start: ForkStart | null } | null {
    const row = db.stmt("SELECT runs, start FROM thread_fork_views WHERE thread_id = ?").get(threadId) as { runs: string; start: string | null } | undefined;
    return row ? { runs: JSON.parse(row.runs) as RunView[], start: row.start ? (JSON.parse(row.start) as ForkStart) : null } : null;
  },

  /**
   * The first message the user sent in Claude session `sessionId` that the conversation doesn't show: where a fork's
   * copy of its parent's session ends, once the parent went on in it after the fork was made. Null when it shows them all.
   */
  firstUnshownMessage(db: Db, threadId: string, sessionId: string): { runId: string; messageId: string; text: string } | null {
    const runsShown = conversation(db, threadId);
    const shown = new Map(runsShown.map(({ run, view }) => [run.id, view]));
    // The conversations it carries runs from are the ones that can have gone on in the session since.
    const from = new Set(runsShown.map(({ run }) => run.threadId));
    const said = db
      .stmt(
        `SELECT e.id, e.run_id AS runId, r.thread_id AS threadId, json_extract(${BODY}, '$.messageId') AS messageId, json_extract(${BODY}, '$.text') AS text
         FROM runs r JOIN events e ON e.run_id = r.id LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE r.external_session_id = ? AND e.kind = 'message.completed' AND json_valid(${BODY}) AND json_extract(${BODY}, '$.role') = 'user'
         ORDER BY e.id`,
      )
      .all(sessionId) as { id: number; runId: string; threadId: string | null; messageId: string | null; text: string | null }[];
    const unshown = said.find((message) => {
      const view = shown.get(message.runId);
      return from.has(message.threadId) && (view === undefined || (view !== null && !shows(view, message.id)));
    });
    return unshown ? { runId: unshown.runId, messageId: unshown.messageId ?? "", text: unshown.text ?? "" } : null;
  },
};
