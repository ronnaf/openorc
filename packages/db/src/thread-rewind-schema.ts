/**
 * A conversation's rewinds. Events stay append-only: each rewind records which event ids belong to which of its two
 * branches, and the conversation leaves out the branch that isn't shown now. `branch_from_event_id` is the first event
 * of the shown branch. The session columns say where Claude carries each branch on. A fork keeps what its parent showed
 * when it was made (`thread_fork_views`): each run it carries, up to the newest event then, less what the parent's rewinds
 * had left out. The parent's later rewinds and turns don't change it. Search leaves out what a rewind took out by finding
 * the event each hit was indexed from, by its run and moment: `events_messages` finds it at once. Rewind is off for
 * messages Claude compacted past; `events_activity` finds the compactions without reading every event.
 */
export const threadRewindMigration = `
CREATE TABLE thread_rewinds (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  branch TEXT NOT NULL CHECK (branch IN ('rewound', 'original')),
  branch_from_event_id INTEGER NOT NULL,
  branch_since INTEGER NOT NULL,
  original_session TEXT,
  rewound_session TEXT,
  fork_from_session TEXT,
  fork_at TEXT
);
CREATE INDEX thread_rewinds_thread ON thread_rewinds(thread_id, created_at);
CREATE TABLE thread_rewind_ranges (
  rewind_id TEXT NOT NULL REFERENCES thread_rewinds(id) ON DELETE CASCADE,
  branch TEXT NOT NULL CHECK (branch IN ('rewound', 'original')),
  from_event_id INTEGER NOT NULL,
  to_event_id INTEGER NOT NULL
);
CREATE INDEX thread_rewind_ranges_rewind ON thread_rewind_ranges(rewind_id);
CREATE INDEX events_messages ON events(run_id, ts, seq) WHERE kind = 'message.completed';
CREATE INDEX events_activity ON events(run_id) WHERE kind = 'activity.updated';
CREATE TABLE thread_fork_views (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  runs TEXT NOT NULL CHECK (json_valid(runs)),
  start TEXT CHECK (start IS NULL OR json_valid(start))
);
`;
