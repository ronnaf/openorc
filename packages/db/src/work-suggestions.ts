import { randomUUID } from "node:crypto";
import type { WorkEvidence, WorkSuggestion } from "@openorc/protocol";
import { z } from "zod";
import type { Db } from "./database.js";

/**
 * What was last worked out as worth starting in each project: one set a project, replaced whole when the project is
 * looked at again. `signature` names what that look read, so the same evidence is never thought about twice.
 * `dismissed` holds the titles the person turned down, which outlive the set they were in.
 */
export const workSuggestionsMigration = `
CREATE TABLE work_suggestions (
 project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 generated_at INTEGER NOT NULL,
 signature TEXT NOT NULL,
 items TEXT NOT NULL CHECK (json_valid(items)),
 dismissed TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dismissed))
);
`;

/**
 * When each project was last looked at, whether or not the look kept a new set: a look that found the same evidence,
 * or got no answer it could use, counts too, and is remembered across a restart.
 */
export const workSuggestionsLookedMigration = `
ALTER TABLE work_suggestions ADD COLUMN looked_at INTEGER NOT NULL DEFAULT 0;
UPDATE work_suggestions SET looked_at = generated_at;
`;

/** A suggestion as it was worked out, before it is kept. */
export type SuggestedWork = Pick<WorkSuggestion, "title" | "reason" | "why" | "evidence" | "prompt">;

/** One project's kept suggestions and what they were worked out from. */
export interface WorkSuggestionSet {
  projectId: string;
  generatedAt: number;
  /** When the project was last looked at, which is no earlier than when the set was worked out. */
  lookedAt: number;
  signature: string;
  /** Those the person has neither turned down nor started, in the order they were suggested. */
  items: WorkSuggestion[];
}

interface SetRow {
  project_id: string;
  generated_at: number;
  looked_at: number;
  signature: string;
  items: string;
  dismissed: string;
}

type KeptItem = SuggestedWork & { id: string };

const Opens = z.discriminatedUnion("what", [
  z.object({ what: z.literal("thread"), threadId: z.string() }),
  z.object({ what: z.literal("task"), taskId: z.string() }),
  z.object({ what: z.literal("pull"), number: z.number() }),
  z.object({ what: z.literal("page"), url: z.string() }),
]);
const Evidence: z.ZodType<WorkEvidence> = z.object({
  kind: z.enum(["session", "thread", "lesson", "decision", "task", "pull", "issue", "commit"]),
  label: z.string().nullable(),
  title: z.string(),
  detail: z.string(),
  opens: Opens.nullable(),
});
const KeptItems: z.ZodType<KeptItem[]> = z.array(z.object({ id: z.string(), title: z.string(), reason: z.string(), why: z.string(), evidence: z.array(Evidence), prompt: z.string() }));

/** Turned-down titles kept for a project; the oldest make room. */
const DISMISSED_KEPT = 30;

/**
 * A row's suggestions, or null when any of them is not of the shape this build keeps, as one an earlier build saved is
 * not. Such a set is no set at all: nothing of it is shown, and its project is looked at again at once.
 */
function itemsOf(row: SetRow): KeptItem[] | null {
  const parsed = KeptItems.safeParse(JSON.parse(row.items));
  return parsed.success ? parsed.data : null;
}

function fromRow(row: SetRow): WorkSuggestionSet | null {
  const items = itemsOf(row);
  if (!items) return null;
  return {
    projectId: row.project_id,
    generatedAt: row.generated_at,
    lookedAt: row.looked_at,
    signature: row.signature,
    items: items.map((item) => ({ ...item, projectId: row.project_id, generatedAt: row.generated_at })),
  };
}

const rowOf = (db: Db, projectId: string) => db.stmt("SELECT * FROM work_suggestions WHERE project_id = ?").get(projectId) as unknown as SetRow | undefined;

export const workSuggestions = {
  /** A project's kept set. Null when it has none, or none this build can read. */
  get(db: Db, projectId: string): WorkSuggestionSet | null {
    const row = rowOf(db, projectId);
    return row ? fromRow(row) : null;
  },

  /**
   * The set of every project still on the list that was looked at since `since`, the most recently worked out first. A
   * set this build cannot read is left out.
   */
  listed(db: Db, since: number): WorkSuggestionSet[] {
    const rows = db
      .stmt("SELECT s.* FROM work_suggestions s JOIN projects p ON p.id = s.project_id WHERE p.removed_at IS NULL AND s.looked_at >= ? ORDER BY s.generated_at DESC, s.project_id")
      .all(since) as unknown as SetRow[];
    return rows.flatMap((row) => fromRow(row) ?? []);
  },

  /** The titles the person turned down in a project, the newest last. They outlive every set, one this build cannot read included. */
  turnedDown(db: Db, projectId: string): string[] {
    const row = rowOf(db, projectId);
    return row ? (JSON.parse(row.dismissed) as string[]) : [];
  },

  /** Keeps a project's new set in place of its old one, as looked at when it was worked out. What the person turned down stays turned down. */
  replace(db: Db, set: { projectId: string; generatedAt: number; signature: string; items: SuggestedWork[] }): void {
    const items = set.items.map(({ title, reason, why, evidence, prompt }): KeptItem => ({ id: randomUUID(), title, reason, why, evidence, prompt }));
    db.stmt(
      `INSERT INTO work_suggestions (project_id, generated_at, looked_at, signature, items) VALUES (?1, ?2, ?2, ?3, ?4)
       ON CONFLICT(project_id) DO UPDATE SET generated_at = excluded.generated_at, looked_at = excluded.looked_at, signature = excluded.signature, items = excluded.items`,
    ).run(set.projectId, set.generatedAt, set.signature, JSON.stringify(items));
  },

  /**
   * Records a look at a project that left its set as it was. A project with no set this build can read is given an
   * empty one that stands on nothing, so the look is remembered all the same.
   */
  looked(db: Db, projectId: string, at: number): void {
    db.transaction(() => {
      const row = rowOf(db, projectId);
      if (row && itemsOf(row)) db.stmt("UPDATE work_suggestions SET looked_at = ? WHERE project_id = ?").run(at, projectId);
      else workSuggestions.replace(db, { projectId, generatedAt: at, signature: "", items: [] });
    });
  },

  /**
   * Takes out of a project's set the suggestions whose brief `words` holds, as a thread's first message does when it
   * starts from one. They were taken up, not turned down. Their titles; none when the set holds none of them.
   */
  takeUp(db: Db, projectId: string, words: string): string[] {
    return db.transaction(() => {
      const row = rowOf(db, projectId);
      const items = (row && itemsOf(row)) ?? [];
      const taken = items.filter((item) => words.includes(item.prompt));
      if (taken.length > 0) db.stmt("UPDATE work_suggestions SET items = ? WHERE project_id = ?").run(JSON.stringify(items.filter((item) => !taken.includes(item))), projectId);
      return taken.map((item) => item.title);
    });
  },

  /** Takes one suggestion out of its project's set and keeps its title as turned down. False when no set holds it. */
  dismiss(db: Db, id: string): boolean {
    return db.transaction(() => {
      const row = db.stmt("SELECT * FROM work_suggestions WHERE EXISTS (SELECT 1 FROM json_each(items) WHERE json_extract(value, '$.id') = ?)").get(id) as unknown as SetRow | undefined;
      const items = row ? itemsOf(row) : null;
      if (!row || !items) return false;
      const title = items.find((item) => item.id === id)!.title;
      const dismissed = [...(JSON.parse(row.dismissed) as string[]).filter((kept) => kept !== title), title].slice(-DISMISSED_KEPT);
      db.stmt("UPDATE work_suggestions SET items = ?, dismissed = ? WHERE project_id = ?").run(JSON.stringify(items.filter((item) => item.id !== id)), JSON.stringify(dismissed), row.project_id);
      return true;
    });
  },
};
