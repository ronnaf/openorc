import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CLAUDE_WRITE_TOOL, claudeCreatedFile } from "@openorc/agents";
import { fileCreationRows, type Db, type FileCreationRow } from "@openorc/db";
import type { ThreadOutput } from "@openorc/protocol";

/** Events read before the list stops looking further back. */
const EVENTS = 2000;
/** Files the list names. */
const LISTED = 200;

/** Documents and media: what a thread hands over beside its code, which Changes already lists. */
const HANDED_OVER = new Set(
  [".md", ".mdx", ".txt", ".pdf", ".csv", ".tsv", ".docx", ".xlsx", ".pptx"].concat([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".mp4", ".mov", ".webm", ".mp3", ".wav", ".m4a"]),
);

/** Under a hidden folder of the home, where an agent keeps notes and settings of its own. */
function inHiddenHome(file: string): boolean {
  const [first = ""] = path.relative(os.homedir(), file).split(path.sep);
  return first.startsWith(".") && first !== "..";
}

/** A document or a picture, in the thread's folder or anywhere a person keeps files. */
function handedOver(file: string, folder: string): boolean {
  if (!HANDED_OVER.has(path.extname(file).toLowerCase())) return false;
  return file.startsWith(folder + path.sep) || !inHiddenHome(file);
}

/**
 * The file an event says its agent created. Each agent says it its own way: Codex and the ACP agents report a file
 * they added, Claude Code's Write tool says so when it finishes, and an image an agent generated has its own path.
 */
function createdPath(row: FileCreationRow): string | null {
  if (row.kind === "file.changed") return row.change === "add" ? row.path : null;
  if (row.kind === "activity.updated") return row.imagePath;
  return row.output ? claudeCreatedFile(row.output) : null;
}

/** The documents and media a thread's agent created that are still there, newest first. `folder` is where its relative paths start. */
export async function threadOutputs(db: Db, threadId: string, folder: string): Promise<ThreadOutput[]> {
  const created = new Map<string, number>();
  for (const row of fileCreationRows(db, threadId, CLAUDE_WRITE_TOOL, EVENTS)) {
    const named = createdPath(row);
    const file = named ? path.resolve(folder, named) : null;
    if (file && handedOver(file, folder) && !created.has(file)) created.set(file, row.ts);
  }
  const outputs = await Promise.all(
    [...created].slice(0, LISTED).map(async ([file, createdAt]) => {
      const there = await stat(file).catch(() => null);
      return there?.isFile() ? { path: file, createdAt } : null;
    }),
  );
  return outputs.filter((output): output is ThreadOutput => output !== null);
}
