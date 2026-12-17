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

/**
 * SQL for the ids of the subagents a rewind took out: each one whose first event falls in a range its conversation's
 * rewinds leave out now, and every subagent under one. A subagent goes whole with the turn that started it, and an
 * undo or redo swaps it back with that turn. Every reader that leaves such subagents out uses this.
 */
export const rewoundSubagentIds = `WITH RECURSIVE rewound(id) AS (
    SELECT s.thread_id FROM thread_rewinds rw
      JOIN thread_rewind_ranges rr ON rr.rewind_id = rw.id AND rr.branch <> rw.branch
      JOIN threads helper INDEXED BY threads_parent ON helper.parent_thread_id = rw.thread_id
      JOIN subagents s ON s.thread_id = helper.id
    WHERE helper.parent_thread_id IS NOT NULL
      AND (SELECT e.id FROM events e WHERE e.run_id = s.run_id ORDER BY e.seq LIMIT 1) BETWEEN rr.from_event_id AND rr.to_event_id
    UNION SELECT t.id FROM threads t INDEXED BY threads_parent JOIN rewound r ON t.parent_thread_id = r.id
      WHERE t.parent_thread_id IS NOT NULL AND t.parent_relation = 'subagent'
  ) SELECT id FROM rewound`;

const BODY = "COALESCE(a.content, e.payload)";
export const newestEvent = (db: Db): number => (db.stmt("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id;

/** Where the agent took in the message recorded as event `eventId`, when it was sent while the agent worked; null otherwise. */
function takenInAt(db: Db, eventId: number, messageId: string): number | null {
  const row = db
    .stmt(
      `SELECT e.id FROM events e LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
       WHERE e.run_id = (SELECT run_id FROM events WHERE id = ?) AND e.id > ? AND e.kind = 'message.received'
         AND json_valid(${BODY}) AND json_extract(${BODY}, '$.messageId') = ?
       ORDER BY e.id LIMIT 1`,
    )
    .get(eventId, eventId, messageId) as { id: number } | undefined;
  return row?.id ?? null;
}

/** The user's messages event `eventId`'s run recorded after it and before event `before`: sent while the agent worked, taken in with it. */
function sentBetween(db: Db, eventId: number, before: number): number[] {
  const rows = db
    .stmt(
      `SELECT e.id FROM events e LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
       WHERE e.run_id = (SELECT run_id FROM events WHERE id = ?) AND e.id > ? AND e.id < ? AND e.kind = 'message.completed'
         AND json_valid(${BODY}) AND json_extract(${BODY}, '$.role') = 'user'`,
    )
    .all(eventId, eventId, before) as { id: number }[];
  return rows.map((row) => row.id);
}

export const rewinds = {
  /**
   * The conversation goes back to the user message recorded as event `eventId`: that message and everything after it
   * so far become the original branch, which stops showing. What comes next is the rewound branch. A message sent while
   * the agent worked joined its conversation only where the agent took it in, so what the agent said until then still
   * shows, as the agent remembers it. The messages sent after it and taken in with it go with it.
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
      const takenIn = takenInAt(db, input.eventId, input.messageId);
      const range = db.stmt("INSERT INTO thread_rewind_ranges (rewind_id, branch, from_event_id, to_event_id) VALUES (?, 'original', ?, ?)");
      const original: [number, number][] = takenIn
        ? [[input.eventId, input.eventId], ...sentBetween(db, input.eventId, takenIn).map((event): [number, number] => [event, event]), [takenIn, newest]]
        : [[input.eventId, newest]];
      for (const [from, to] of original) range.run(id, from, to);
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
    const hidden = rewinds.hiddenRanges(db, threadId);
    if (!hidden.length) return new Set();
    const outside = hidden.map(() => "NOT (e.id BETWEEN ? AND ?)").join(" AND ");
    const rows = db
      .stmt(
        `SELECT r.id FROM runs r WHERE r.thread_id = ? AND EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND ${outside})`,
      )
      .all(threadId, ...hidden.flat()) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  },

  /** The ids `rewoundSubagentIds` names, for a query that can't hold the search for them itself. */
  rewoundSubagents(db: Db): string[] {
    return (db.stmt(rewoundSubagentIds).all() as { id: string }[]).map((row) => row.id);
  },

  /** The event id ranges the conversation's rewinds leave out now, inclusive. They only hide the conversation's own events. */
  hiddenRanges(db: Db, threadId: string): [number, number][] {
    const rows = db
      .stmt(
        `SELECT rr.from_event_id AS fromId, rr.to_event_id AS toId FROM thread_rewinds rw
         JOIN thread_rewind_ranges rr ON rr.rewind_id = rw.id AND rr.branch <> rw.branch WHERE rw.thread_id = ?`,
      )
      .all(threadId) as { fromId: number; toId: number }[];
    return rows.map((range) => [range.fromId, range.toId]);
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

  /**
   * The tool calls runs `runIds` made from event `fromEventId` on that their conversations still show, oldest first, each
   * with its run, name and input. A call streamed in starts with an empty input, which an update fills in once the agent
   * has written it whole.
   */
  toolCalls(db: Db, runIds: string[], fromEventId: number): { runId: string; name: string; input: unknown }[] {
    const rows = db
      .stmt(
        `SELECT e.run_id AS runId, ${BODY} AS body FROM events e LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE e.run_id IN (SELECT value FROM json_each(?)) AND e.id >= ? AND json_valid(${BODY})
           AND (e.kind = 'tool.started' OR (e.kind = 'tool.updated' AND json_extract(${BODY}, '$.input') IS NOT NULL))
           AND ${shownEvent("e.id", "e.run_id")}
         ORDER BY e.id`,
      )
      .all(JSON.stringify(runIds), fromEventId) as { runId: string; body: string }[];
    const calls = new Map<string, { runId: string; name: string; input: unknown }>();
    for (const row of rows) {
      const event = JSON.parse(row.body) as { type: string; toolCallId: string; name?: string; input?: unknown };
      const key = `${row.runId}\0${event.toolCallId}`;
      const call = calls.get(key);
      if (event.type === "tool.started") calls.set(key, { runId: row.runId, name: event.name ?? "", input: event.input });
      else if (call) call.input = event.input;
    }
    return [...calls.values()];
  },

  /** A user message the conversation still shows, by OpenOrc's id for it, and whether the ledger redacted secrets in it. */
  userMessage(db: Db, threadId: string, messageId: string): { eventId: number; runId: string; text: string; attachments: string[]; redacted: boolean } | null {
    const row = db
      .stmt(
        `SELECT e.id, e.run_id AS runId, e.redacted, ${BODY} AS body FROM events e JOIN runs r ON r.id = e.run_id LEFT JOIN artifacts a ON a.event_id = e.id AND a.kind = 'payload'
         WHERE r.thread_id = ? AND e.kind = 'message.completed' AND json_valid(${BODY}) AND json_extract(${BODY}, '$.messageId') = ? AND json_extract(${BODY}, '$.role') = 'user'
           AND ${shownEvent("e.id", "e.run_id")}
         ORDER BY e.id DESC LIMIT 1`,
      )
      .get(threadId, messageId) as { id: number; runId: string; redacted: number; body: string } | undefined;
    if (!row) return null;
    const message = JSON.parse(row.body) as { text?: string; attachments?: string[] };
    return { eventId: row.id, runId: row.runId, text: message.text ?? "", attachments: message.attachments ?? [], redacted: row.redacted === 1 };
  },
};
