import { randomUUID } from "node:crypto";
import type { CanvasNode, CanvasSummary } from "@openorc/protocol";
import type { Db } from "./database.js";

/** A project's canvases, and each canvas's layers as JSON, one row a layer so an edit writes only what it touched. */
export const canvasesMigration = `
CREATE TABLE canvases (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 name TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX canvases_project ON canvases(project_id, updated_at);
CREATE TABLE canvas_nodes (
 canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
 id TEXT NOT NULL,
 node TEXT NOT NULL,
 PRIMARY KEY (canvas_id, id)
) WITHOUT ROWID;
`;

interface CanvasRow {
  id: string;
  project_id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

const FIELDS = "id, project_id, name, created_at, updated_at";
const fromRow = (row: CanvasRow): CanvasSummary => ({ id: row.id, projectId: row.project_id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at });

export const canvases = {
  /** A project's canvases, the latest edited first. */
  list(db: Db, projectId: string): CanvasSummary[] {
    return (db.stmt(`SELECT ${FIELDS} FROM canvases WHERE project_id = ? ORDER BY updated_at DESC`).all(projectId) as unknown as CanvasRow[]).map(fromRow);
  },
  get(db: Db, id: string): CanvasSummary | null {
    const row = db.stmt(`SELECT ${FIELDS} FROM canvases WHERE id = ?`).get(id) as unknown as CanvasRow | undefined;
    return row ? fromRow(row) : null;
  },
  create(db: Db, projectId: string, name: string, id: string = randomUUID()): CanvasSummary {
    const at = Date.now();
    db.stmt("INSERT INTO canvases(id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, projectId, name, at, at);
    return { id, projectId, name, createdAt: at, updatedAt: at };
  },
  rename(db: Db, id: string, name: string): void {
    db.stmt("UPDATE canvases SET name = ?, updated_at = ? WHERE id = ?").run(name, Date.now(), id);
  },
  remove(db: Db, id: string): void {
    db.stmt("DELETE FROM canvases WHERE id = ?").run(id);
  },
  nodes(db: Db, id: string): CanvasNode[] {
    return (db.stmt("SELECT node FROM canvas_nodes WHERE canvas_id = ?").all(id) as unknown as { node: string }[]).map((row) => JSON.parse(row.node) as CanvasNode);
  },
  /** Saves layers written since the last save and forgets removed ones, in one transaction. */
  save(db: Db, id: string, written: Iterable<CanvasNode>, removed: Iterable<string>, at: number = Date.now()): void {
    db.transaction(() => {
      const write = db.stmt("INSERT INTO canvas_nodes(canvas_id, id, node) VALUES (?, ?, ?) ON CONFLICT(canvas_id, id) DO UPDATE SET node = excluded.node");
      const forget = db.stmt("DELETE FROM canvas_nodes WHERE canvas_id = ? AND id = ?");
      for (const node of written) write.run(id, node.id, JSON.stringify(node));
      for (const nodeId of removed) forget.run(id, nodeId);
      db.stmt("UPDATE canvases SET updated_at = ? WHERE id = ?").run(at, id);
    });
  },
  /** Every kept image any canvas's layers show, by its source. */
  imageSources(db: Db): string[] {
    const rows = db.stmt("SELECT DISTINCT json_extract(node, '$.src') AS src FROM canvas_nodes WHERE json_extract(node, '$.src') LIKE 'asset:%'").all() as unknown as { src: string }[];
    return rows.map((row) => row.src);
  },
};
