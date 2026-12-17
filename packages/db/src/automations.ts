import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  WORKSPACE_ID,
  type AgentKind,
  type Automation,
  type AutomationAction,
  type AutomationDraft,
  type AutomationRun,
  type AutomationTrigger,
  type DescribedAutomation,
  type PullRequestReviewEvent,
  type Task,
  type Thread,
} from "@openorc/protocol";
import type { Db } from "./database.js";
import { tasks, threads } from "./repos.js";
import { retiredTaskIds } from "./retired-teams.js";
import { VISIBLE } from "./thread-visible.js";

/**
 * A project's automations, and what each has already answered to. An automation remembers when it was switched on and
 * when it last looked, so one switched on acts only on what happens from then. A firing is one thing that happened,
 * by a key that tells it from the others, kept so it is acted on once.
 */
export const automationsMigration = `
CREATE TABLE automations (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
 name TEXT NOT NULL,
 trigger TEXT NOT NULL,
 actions TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
 proposed INTEGER NOT NULL DEFAULT 0 CHECK (proposed IN (0, 1)),
 made_by_agent TEXT,
 made_by_thread_id TEXT,
 watching_since INTEGER,
 looked_at INTEGER,
 problem TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX automations_project ON automations(project_id, created_at);
CREATE TABLE automation_firings (
 automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
 key TEXT NOT NULL,
 at INTEGER NOT NULL,
 acted INTEGER NOT NULL CHECK (acted IN (0, 1)),
 thread_id TEXT,
 PRIMARY KEY (automation_id, key)
) WITHOUT ROWID;
CREATE INDEX automation_firings_thread ON automation_firings(thread_id) WHERE thread_id IS NOT NULL;
`;

/**
 * A run as the person reads it: what happened and the pull request it was about, why acting on it failed, and the
 * verdict a review it started posted with. Drafts are automations a person described, while the thread drafting each
 * has written none yet.
 */
export const automationRunsMigration = `
ALTER TABLE automation_firings ADD COLUMN title TEXT;
ALTER TABLE automation_firings ADD COLUMN pull INTEGER;
ALTER TABLE automation_firings ADD COLUMN problem TEXT;
ALTER TABLE automation_firings ADD COLUMN verdict TEXT CHECK (verdict IN ('comment', 'approve', 'request_changes'));
CREATE INDEX automation_firings_runs ON automation_firings(automation_id, at) WHERE acted = 1 OR problem IS NOT NULL;
CREATE TABLE automation_drafts (
 thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 words TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
`;

/**
 * When an automation last tried to look, kept apart from when a look last worked, so one that fails from its first look
 * still waits its interval. A review that posts by itself posts as the reviewer app, so a review step no longer says who
 * it posts as, and a review waiting to post as the person posts as the app.
 */
export function automationTriesMigration(raw: DatabaseSync): void {
  raw.exec(`
    ALTER TABLE automations ADD COLUMN tried_at INTEGER;
    UPDATE automations SET tried_at = looked_at;
    UPDATE pull_request_reviews SET post_as = 'app' WHERE post_as = 'you';
  `);
  const rewrite = raw.prepare("UPDATE automations SET actions = ? WHERE id = ?");
  for (const row of raw.prepare("SELECT id, actions FROM automations WHERE json_valid(actions)").all() as { id: string; actions: string }[]) {
    const steps: unknown = JSON.parse(row.actions);
    if (!Array.isArray(steps)) continue;
    const named = (step: unknown): step is { kind: "review"; as: unknown } => typeof step === "object" && step !== null && (step as { kind?: unknown }).kind === "review" && "as" in step;
    if (!steps.some(named)) continue;
    const kept = steps.map((step: unknown) => {
      if (!named(step)) return step;
      const { as: _as, ...rest } = step;
      return rest;
    });
    rewrite.run(JSON.stringify(kept), row.id);
  }
}

interface AutomationRow {
  id: string;
  project_id: string;
  task_id: string | null;
  name: string;
  trigger: string;
  actions: string;
  enabled: number;
  proposed: number;
  made_by_agent: AgentKind | null;
  made_by_thread_id: string | null;
  made_by_title: string | null;
  watching_since: number | null;
  looked_at: number | null;
  tried_at: number | null;
  problem: string | null;
  last_run: string | null;
  created_at: number;
}

/**
 * An automation with what its engine keeps on it: since when it acts, when a look last worked, and when it last tried
 * one. Never looked, its next look only notes what is there; its interval counts from its last try, working or not.
 */
export type WatchedAutomation = Automation & { watchingSince: number; lookedAt: number | null; triedAt: number | null };

/** A run is a firing it acted on, or failed to: what it only noted, on the look after it was switched on, is none. */
const RUN = "(acted = 1 OR problem IS NOT NULL)";
const RUN_FIELDS = "key, at, title, thread_id AS threadId, pull, problem, verdict";

const SELECT = `SELECT a.*, t.title AS made_by_title,
 (SELECT json_object('key', f.key, 'at', f.at, 'title', f.title, 'threadId', f.thread_id, 'pull', f.pull, 'problem', f.problem, 'verdict', f.verdict)
   FROM automation_firings f WHERE f.automation_id = a.id AND (f.acted = 1 OR f.problem IS NOT NULL) ORDER BY f.at DESC LIMIT 1) AS last_run
 FROM automations a LEFT JOIN threads t ON t.id = a.made_by_thread_id`;

const fromRow = (row: AutomationRow): WatchedAutomation => ({
  id: row.id,
  projectId: row.project_id,
  taskId: row.task_id,
  name: row.name,
  trigger: JSON.parse(row.trigger) as AutomationTrigger,
  actions: JSON.parse(row.actions) as AutomationAction[],
  enabled: row.enabled === 1,
  proposed: row.proposed === 1,
  // A thread that is gone leaves the agent that wrote it.
  madeBy: row.made_by_agent ? { agent: row.made_by_agent, threadId: row.made_by_title === null ? null : row.made_by_thread_id, threadTitle: row.made_by_title } : null,
  lastRun: row.last_run ? (JSON.parse(row.last_run) as AutomationRun) : null,
  problem: row.problem,
  createdAt: row.created_at,
  watchingSince: row.watching_since ?? row.created_at,
  lookedAt: row.looked_at,
  triedAt: row.tried_at,
});

const publicOf = ({ lookedAt: _looked, triedAt: _tried, ...automation }: WatchedAutomation): Automation => ({ ...automation, watchingSince: automation.enabled ? automation.watchingSince : null });

/** What a pull request belongs to here: the thread that opened it, and the task that thread works on. */
export const pullRequestOwners = {
  /** The thread that opened this pull request, the latest when several name it. */
  thread(db: Db, projectId: string, url: string): Thread | null {
    const row = db.stmt(`SELECT id FROM threads WHERE ${VISIBLE} AND project_id = ? AND pr_url = ? ORDER BY last_activity_at DESC LIMIT 1`).get(projectId, url) as { id: string } | undefined;
    return row ? threads.get(db, row.id) : null;
  },
  /** The task whose work a thread does, or that the thread was started for: the latest, and never an archived one. */
  task(db: Db, threadId: string): Task | null {
    const row = db
      .stmt(
        `SELECT id FROM tasks WHERE status != 'archived' AND id NOT IN (${retiredTaskIds})
          AND (execution_thread_id = ?1 OR id IN (SELECT task_id FROM task_threads WHERE thread_id = ?1)) ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(threadId) as { id: string } | undefined;
    return row ? tasks.get(db, row.id) : null;
  },
};

/** The newest thread working in a trigger program's folder in the personal workspace: the one its agent writes it in. */
export function triggerThread(db: Db, folder: string): Thread | null {
  const row = db.stmt(`SELECT id FROM threads WHERE ${VISIBLE} AND project_id = ? AND working_directory = ? ORDER BY created_at DESC LIMIT 1`).get(WORKSPACE_ID, folder) as { id: string } | undefined;
  return row ? threads.get(db, row.id) : null;
}

export const automations = {
  list(db: Db, projectId?: string): Automation[] {
    const rows = db.stmt(`${SELECT} WHERE (?1 IS NULL OR a.project_id = ?1) ORDER BY a.created_at, a.id`).all(projectId ?? null);
    return (rows as unknown as AutomationRow[]).map(fromRow).map(publicOf);
  },
  get(db: Db, id: string): Automation | null {
    const row = db.stmt(`${SELECT} WHERE a.id = ?`).get(id) as unknown as AutomationRow | undefined;
    return row ? publicOf(fromRow(row)) : null;
  },
  /** The ones switched on, for the engine. */
  watching(db: Db): WatchedAutomation[] {
    return (db.stmt(`${SELECT} WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all() as unknown as AutomationRow[]).map(fromRow);
  },
  /** A person's starts switched on; an agent's waits, proposed, for the person. */
  insert(db: Db, draft: AutomationDraft, madeBy?: { agent: AgentKind; threadId: string }): Automation {
    const id = randomUUID();
    const now = Date.now();
    db.stmt(
      `INSERT INTO automations (id, project_id, task_id, name, trigger, actions, enabled, proposed, made_by_agent, made_by_thread_id, watching_since, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      draft.projectId,
      draft.taskId ?? null,
      draft.name,
      JSON.stringify(draft.trigger),
      JSON.stringify(draft.actions),
      Number(!madeBy),
      Number(Boolean(madeBy)),
      madeBy?.agent ?? null,
      madeBy?.threadId ?? null,
      madeBy ? null : now,
      now,
      now,
    );
    return automations.get(db, id) as Automation;
  },
  /** What it waits for and does, rewritten. It looks afresh, since what it noted was noted for the trigger it had. */
  rewrite(db: Db, id: string, draft: Pick<AutomationDraft, "name" | "trigger" | "actions">): Automation {
    const now = Date.now();
    db.transaction(() => {
      db.stmt("UPDATE automations SET name = ?, trigger = ?, actions = ?, watching_since = ?, looked_at = NULL, tried_at = NULL, problem = NULL, updated_at = ? WHERE id = ?").run(
        draft.name,
        JSON.stringify(draft.trigger),
        JSON.stringify(draft.actions),
        now,
        now,
        id,
      );
      db.stmt(`DELETE FROM automation_firings WHERE automation_id = ? AND NOT ${RUN}`).run(id);
    });
    return automations.get(db, id) as Automation;
  },
  /**
   * Switched on, it acts on what happens from now, and one an agent proposed is the person's from then. Switched off by
   * the person, it stops looking, so what went wrong with its last look goes with it.
   */
  setEnabled(db: Db, id: string, enabled: boolean): void {
    const now = Date.now();
    if (!enabled) return void db.stmt("UPDATE automations SET enabled = 0, problem = NULL, updated_at = ? WHERE id = ?").run(now, id);
    db.transaction(() => {
      db.stmt("UPDATE automations SET enabled = 1, proposed = 0, watching_since = ?, looked_at = NULL, tried_at = NULL, problem = NULL, updated_at = ? WHERE id = ?").run(now, now, id);
      db.stmt(`DELETE FROM automation_firings WHERE automation_id = ? AND NOT ${RUN}`).run(id);
    });
  },
  remove(db: Db, id: string): void {
    db.stmt("DELETE FROM automations WHERE id = ?").run(id);
  },
  /**
   * A look tried by one still switched on: when, and what went wrong with it, if anything did. Only a look that works
   * counts as looked, so after one that fails its first look that works still only notes what is there.
   */
  looked(db: Db, id: string, problem: string | null): void {
    db.stmt("UPDATE automations SET tried_at = ?1, looked_at = CASE WHEN ?2 IS NULL THEN ?1 ELSE looked_at END, problem = ?2 WHERE id = ?3 AND enabled = 1").run(Date.now(), problem, id);
  },
  /** Switched off by the app itself, with why. */
  halt(db: Db, id: string, problem: string): void {
    db.stmt("UPDATE automations SET enabled = 0, problem = ?, updated_at = ? WHERE id = ?").run(problem, Date.now(), id);
  },
};

export const automationFirings = {
  /** Which of these keys the automation has already answered to. */
  seen(db: Db, automationId: string, keys: readonly string[]): Set<string> {
    if (keys.length === 0) return new Set();
    const rows = db.stmt("SELECT key FROM automation_firings WHERE automation_id = ? AND key IN (SELECT value FROM json_each(?))").all(automationId, JSON.stringify(keys));
    return new Set((rows as unknown as { key: string }[]).map((row) => row.key));
  },
  /**
   * One thing that happened, noted so it is not answered to again: what it was, and the thread its steps work in, or
   * why acting on it failed. `acted` is false for what was only noted, and for what failed.
   */
  record(db: Db, automationId: string, key: string, outcome: { acted: boolean; title?: string; pull?: number | undefined; threadId?: string | null; problem?: string }): void {
    db.stmt("INSERT OR REPLACE INTO automation_firings (automation_id, key, at, acted, title, pull, thread_id, problem) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      automationId,
      key,
      Date.now(),
      Number(outcome.acted),
      outcome.title ?? null,
      outcome.pull ?? null,
      outcome.threadId ?? null,
      outcome.problem ?? null,
    );
  },
  /** Its newest runs, newest first. */
  runs(db: Db, automationId: string, limit: number): AutomationRun[] {
    return db.stmt(`SELECT ${RUN_FIELDS} FROM automation_firings WHERE automation_id = ? AND ${RUN} ORDER BY at DESC LIMIT ?`).all(automationId, limit) as unknown as AutomationRun[];
  },
  /** When each of its runs since then was, and whether it failed. */
  history(db: Db, automationId: string, since: number): { at: number; failed: boolean }[] {
    const rows = db.stmt(`SELECT at, problem IS NOT NULL AS failed FROM automation_firings WHERE automation_id = ? AND ${RUN} AND at >= ? ORDER BY at`).all(automationId, since);
    return (rows as unknown as { at: number; failed: number }[]).map((row) => ({ at: row.at, failed: row.failed === 1 }));
  },
  /** How the review the newest run working in this thread started went: the verdict it posted with, or why it did not post. False when no run works there. */
  settle(db: Db, threadId: string, outcome: { verdict: PullRequestReviewEvent; problem: null } | { verdict: null; problem: string }): boolean {
    const settled = db
      .stmt(
        `UPDATE automation_firings SET verdict = ?, problem = ?
          WHERE (automation_id, key) = (SELECT automation_id, key FROM automation_firings WHERE thread_id = ? AND acted = 1 ORDER BY at DESC LIMIT 1)`,
      )
      .run(outcome.verdict, outcome.problem, threadId);
    return Number(settled.changes) > 0;
  },
  actedSince(db: Db, automationId: string, since: number): number {
    const row = db.stmt("SELECT count(*) AS n FROM automation_firings WHERE automation_id = ? AND acted = 1 AND at >= ?").get(automationId, since);
    return (row as { n: number }).n;
  },
  /** Whether an automation started this thread, so what the thread makes does not set automations off in turn. */
  startedThread(db: Db, threadId: string): boolean {
    return Boolean(db.stmt("SELECT 1 FROM automation_firings WHERE thread_id = ? LIMIT 1").get(threadId));
  },
};

/** What a person described for an agent to write as an automation, kept while the thread it is written in has written none. */
export const automationDrafts = {
  insert(db: Db, draft: Omit<DescribedAutomation, "createdAt">): void {
    db.stmt("INSERT INTO automation_drafts (thread_id, project_id, words, created_at) VALUES (?, ?, ?, ?)").run(draft.threadId, draft.projectId, draft.words, Date.now());
  },
  list(db: Db, projectId?: string): DescribedAutomation[] {
    const rows = db
      .stmt(
        `SELECT thread_id AS threadId, project_id AS projectId, words, created_at AS createdAt FROM automation_drafts
          WHERE (?1 IS NULL OR project_id = ?1) AND thread_id IN (SELECT id FROM threads WHERE ${VISIBLE}) ORDER BY created_at DESC`,
      )
      .all(projectId ?? null);
    return rows as unknown as DescribedAutomation[];
  },
  /** No longer waited for: its thread wrote the automation, or the person let it go. */
  remove(db: Db, threadId: string): boolean {
    return Number(db.stmt("DELETE FROM automation_drafts WHERE thread_id = ?").run(threadId).changes) > 0;
  },
};
