import { COMPACTING_CONTEXT } from "@openorc/protocol";
import { randomUUID } from "node:crypto";
import type { Db } from "./database.js";

export type RewindBranch = "rewound" | "original";

/** A conversation gone back to an earlier user message, and which of its two branches shows now. */
export interface ThreadRewind {
  id: string;
  threadId: string;
  /** OpenOrc's id of the user message the conversation went back to. */
  messageId: string;
  createdAt: number;
  branch: RewindBranch;
  /** The first event of the branch shown now. */
  branchFromEventId: number;
  /** When the branch shown now became the shown one. */
  branchSince: number;
  /** The Claude session the original branch carries on in. */
  originalSession: string | null;
  /** The rewound branch's own Claude session, once a run on it recorded one. */
  rewoundSession: string | null;
  /** The rewound branch's first run continues a fork of this session from `forkAt`; neither means a fresh session. */
  forkFromSession: string | null;
  forkAt: string | null;
}

interface RewindRow {
  id: string;
  thread_id: string;
  message_id: string;
  created_at: number;
  branch: RewindBranch;
  branch_from_event_id: number;
  branch_since: number;
  original_session: string | null;
  rewound_session: string | null;
  fork_from_session: string | null;
  fork_at: string | null;
}

const rewind = (row: RewindRow): ThreadRewind => ({
  id: row.id,
  threadId: row.thread_id,
  messageId: row.message_id,
  createdAt: row.created_at,
  branch: row.branch,
  branchFromEventId: row.branch_from_event_id,
  branchSince: row.branch_since,
  originalSession: row.original_session,
  rewoundSession: row.rewound_session,
  forkFromSession: row.fork_from_session,
  forkAt: row.fork_at,
});

/**
 * SQL that is true for an event its conversation still shows: its id falls in no range of a branch its rewind doesn't
 * show now. Ranges only hide their own conversation's events. Every reader that leaves rewound events out uses this,
 * given SQL for the event's id and its run's id.
 */
export function shownEvent(eventId: string, runId: string): string {
  return `NOT EXISTS (SELECT 1 FROM runs rewound_run
    JOIN thread_rewinds rw ON rw.thread_id = rewound_run.thread_id
    JOIN thread_rewind_ranges rr ON rr.rewind_id = rw.id AND rr.branch <> rw.branch
    WHERE rewound_run.id = ${runId} AND ${eventId} BETWEEN rr.from_event_id AND rr.to_event_id)`;
}

const BODY = "COALESCE(a.content, e.payload)";
const newestEvent = (db: Db): number => (db.stmt("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id;

/** Where a fork of a rewound conversation carries on: a fork of the session its parent showed, cut at `at` when given, or a fresh one. */
export type ForkStart = { fresh: true } | { sessionId: string; at?: string };

/** What a fork shows of the conversation it was made from, fixed when it was made so the parent's later rewinds leave it be. */
export const forkViews = {
  record(db: Db, threadId: string, view: { runIds: string[]; start: ForkStart | null }): void {
    db.stmt("INSERT INTO thread_fork_views (thread_id, run_ids, start) VALUES (?, ?, ?)").run(threadId, JSON.stringify(view.runIds), view.start ? JSON.stringify(view.start) : null);
  },

  /** The parent's runs the fork shows, oldest first, and where a fork of a rewound parent carries on. Null for a fork made before forks kept this. */
  get(db: Db, threadId: string): { runIds: string[]; start: ForkStart | null } | null {
    const row = db.stmt("SELECT run_ids, start FROM thread_fork_views WHERE thread_id = ?").get(threadId) as { run_ids: string; start: string | null } | undefined;
    return row ? { runIds: JSON.parse(row.run_ids) as string[], start: row.start ? (JSON.parse(row.start) as ForkStart) : null } : null;
  },
};

export const rewinds = {
  /**
   * The conversation goes back to the user message recorded as event `eventId`: that message and everything after it
   * so far become the original branch, which stops showing. What comes next is the rewound branch.
   */
  rewind(db: Db, input: { threadId: string; messageId: string; eventId: number; originalSession: string | null; forkFromSession: string | null; forkAt: string | null }): ThreadRewind {
    return db.transaction(() => {
      const newest = newestEvent(db);
      const now = Date.now();
      const id = randomUUID();
      db.stmt(
        `INSERT INTO thread_rewinds (id, thread_id, message_id, created_at, branch, branch_from_event_id, branch_since, original_session, rewound_session, fork_from_session, fork_at)
         VALUES (?, ?, ?, ?, 'rewound', ?, ?, ?, NULL, ?, ?)`,
      ).run(id, input.threadId, input.messageId, now, newest + 1, now, input.originalSession, input.forkFromSession, input.forkAt);
      db.stmt("INSERT INTO thread_rewind_ranges (rewind_id, branch, from_event_id, to_event_id) VALUES (?, 'original', ?, ?)").run(id, input.eventId, newest);
      return rewinds.get(db, id)!;
    });
  },

  /**
   * Undo or redo the conversation's newest rewind: the other branch shows. What the branch shown until now gained since
   * it became current joins it, and `leavingSession`, when a run on it recorded one, is where it carries on later.
   */
  switch(db: Db, rewindId: string, leavingSession: string | null): ThreadRewind {
    return db.transaction(() => {
      const current = rewinds.get(db, rewindId);
      if (!current || rewinds.latest(db, current.threadId)?.id !== rewindId) throw new Error("Only the latest rewind can be undone or redone.");
      const newest = newestEvent(db);
      if (current.branchFromEventId <= newest)
        db.stmt("INSERT INTO thread_rewind_ranges (rewind_id, branch, from_event_id, to_event_id) VALUES (?, ?, ?, ?)").run(rewindId, current.branch, current.branchFromEventId, newest);
      const column = current.branch === "original" ? "original_session" : "rewound_session";
      db.stmt(`UPDATE thread_rewinds SET branch = ?, branch_from_event_id = ?, branch_since = ?, ${column} = COALESCE(?, ${column}) WHERE id = ?`).run(
        current.branch === "rewound" ? "original" : "rewound",
        newest + 1,
        Date.now(),
        leavingSession,
        rewindId,
      );
      return rewinds.get(db, rewindId)!;
    });
  },

  get(db: Db, id: string): ThreadRewind | null {
    const row = db.stmt("SELECT * FROM thread_rewinds WHERE id = ?").get(id) as unknown as RewindRow | undefined;
    return row ? rewind(row) : null;
  },

  /** A conversation's rewinds, oldest first. Only the last one can be undone or redone. */
  list(db: Db, threadId: string): ThreadRewind[] {
    return (db.stmt("SELECT * FROM thread_rewinds WHERE thread_id = ? ORDER BY created_at, rowid").all(threadId) as unknown as RewindRow[]).map(rewind);
  },

  latest(db: Db, threadId: string): ThreadRewind | null {
    return rewinds.list(db, threadId).at(-1) ?? null;
  },

  /**
   * The run whose shown events come last before the first one the rewind leaves out, where its marker goes; null at the
   * top. A branch undone before anything was said on it leaves nothing out, so its marker follows what it had set aside.
   * Every summary asks, so it steps back over the conversation's hidden ranges instead of testing each event, and reads
   * each run from its end: a run's events are numbered in the order they were written.
   */
  markerRun(db: Db, rewindId: string): string | null {
    const ranges = db
      .stmt(
        `SELECT rw.id AS rewindId, rw.thread_id AS threadId, rr.from_event_id AS fromId, rr.to_event_id AS toId, rr.branch <> rw.branch AS hidden
         FROM thread_rewinds rw JOIN thread_rewind_ranges rr ON rr.rewind_id = rw.id
         WHERE rw.thread_id = (SELECT thread_id FROM thread_rewinds WHERE id = ?)`,
      )
      .all(rewindId) as { rewindId: string; threadId: string; fromId: number; toId: number; hidden: number }[];
    const own = ranges.filter((range) => range.rewindId === rewindId);
    if (!own.length) return null;
    const left = own.filter((range) => range.hidden);
    let before = left.length ? Math.min(...left.map((range) => range.fromId)) : Math.max(...own.map((range) => range.toId)) + 1;
    const lastBefore = db.stmt(
      `SELECT r.id AS runId, (SELECT e.id FROM events e WHERE e.run_id = r.id AND e.id < ? ORDER BY e.seq DESC LIMIT 1) AS id
       FROM runs r WHERE r.thread_id = ? AND (SELECT e.id FROM events e WHERE e.run_id = r.id ORDER BY e.seq LIMIT 1) < ?
       ORDER BY id DESC LIMIT 1`,
    );
    for (;;) {
      const last = lastBefore.get(before, own[0]!.threadId, before) as { runId: string; id: number } | undefined;
      if (!last) return null;
      const hiding = ranges.find((range) => range.hidden && last.id >= range.fromId && last.id <= range.toId);
      if (!hiding) return last.runId;
      before = hiding.fromId;
    }
  },

  /**
   * Runs of the conversation whose every event a rewind left out, so they show nothing at all. The few hidden ranges are
   * read once and checked as plain id bounds, so a long conversation costs one indexed scan per run.
   */
  rewoundRuns(db: Db, threadId: string): Set<string> {
    const hidden = db
      .stmt(
        `SELECT rr.from_event_id AS fromId, rr.to_event_id AS toId FROM thread_rewinds rw
         JOIN thread_rewind_ranges rr ON rr.rewind_id = rw.id AND rr.branch <> rw.branch WHERE rw.thread_id = ?`,
      )
      .all(threadId) as { fromId: number; toId: number }[];
    if (!hidden.length) return new Set();
    const outside = hidden.map(() => "NOT (e.id BETWEEN ? AND ?)").join(" AND ");
    const rows = db
      .stmt(
        `SELECT r.id FROM runs r WHERE r.thread_id = ? AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND ${outside})`,
      )
      .all(threadId, ...hidden.flatMap((range) => [range.fromId, range.toId])) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  },

  /**
   * The user messages Claude can no longer go back to: those its session compacted after. A rewind cuts the session the
   * message's run worked in, and Claude can't resume a compacted session at a line from before the compaction.
   */
  compactedMessages(db: Db, threadId: string): string[] {
    const rows = db
      .stmt(
        `WITH compacted AS (
           SELECT r.external_session_id AS session, MAX(e.id) AS last FROM runs r JOIN events e ON e.run_id = r.id
           WHERE r.thread_id = ? AND r.external_session_id IS NOT NULL AND e.kind = 'activity.updated' AND json_valid(e.payload)
             AND json_extract(e.payload, '$.label') = ? AND json_extract(e.payload, '$.status') = 'success'
           GROUP BY r.external_session_id)
         SELECT json_extract(${BODY}, '$.messageId') AS id FROM runs r JOIN compacted c ON c.session = r.external_session_id
           JOIN events e ON e.run_id = r.id LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE r.thread_id = ? AND e.kind = 'message.completed' AND e.id < c.last AND json_valid(${BODY}) AND json_extract(${BODY}, '$.role') = 'user'`,
      )
      .all(threadId, COMPACTING_CONTEXT, threadId) as { id: string | null }[];
    return rows.flatMap((row) => (row.id ? [row.id] : []));
  },

  /**
   * The user message the conversation still opens with: going back to it starts the agent afresh. Null when it opens
   * with something else, such as the kickoff of an agent that started it, which the agent would forget.
   */
  openingUserMessage(db: Db, threadId: string): string | null {
    const row = db
      .stmt(
        `SELECT json_extract(${BODY}, '$.messageId') AS id, json_extract(${BODY}, '$.role') AS role FROM events e JOIN runs r ON r.id = e.run_id LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE r.thread_id = ? AND e.kind = 'message.completed' AND json_valid(${BODY}) AND ${shownEvent("e.id", "e.run_id")}
         ORDER BY e.id LIMIT 1`,
      )
      .get(threadId) as { id: string | null; role: string } | undefined;
    return row?.role === "user" ? row.id : null;
  },

  /** The id of the newest message anyone said in the conversation, shown or not; 0 before the first. */
  lastMessageEvent(db: Db, threadId: string): number {
    const row = db.stmt("SELECT COALESCE(MAX(e.id), 0) AS id FROM events e JOIN runs r ON r.id = e.run_id WHERE r.thread_id = ? AND e.kind = 'message.completed'").get(threadId) as { id: number };
    return row.id;
  },

  /** A user message the conversation still shows, by OpenOrc's id for it. */
  userMessage(db: Db, threadId: string, messageId: string): { eventId: number; runId: string; text: string; attachments: string[] } | null {
    const row = db
      .stmt(
        `SELECT e.id, e.run_id AS runId, ${BODY} AS body FROM events e JOIN runs r ON r.id = e.run_id LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE r.thread_id = ? AND e.kind = 'message.completed' AND json_valid(${BODY}) AND json_extract(${BODY}, '$.messageId') = ? AND json_extract(${BODY}, '$.role') = 'user'
           AND ${shownEvent("e.id", "e.run_id")}
         ORDER BY e.id DESC LIMIT 1`,
      )
      .get(threadId, messageId) as { id: number; runId: string; body: string } | undefined;
    if (!row) return null;
    const message = JSON.parse(row.body) as { text?: string; attachments?: string[] };
    return { eventId: row.id, runId: row.runId, text: message.text ?? "", attachments: message.attachments ?? [] };
  },
};
