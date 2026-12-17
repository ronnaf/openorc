import { access } from "node:fs/promises";
import path from "node:path";
import { SESSION_ID } from "@openorc/protocol";
import { claudeMessageUuid, sessionText } from "./rewind.js";

/** A file as it was before a message, from Claude's own backups: the backup that holds it then, or null when it didn't exist. */
export interface FileBefore {
  path: string;
  backup: string | null;
}

export interface FilesBeforeInput {
  /** The sessions the conversation went on in from the message on, the message's own first, each with its Claude account's config folder. */
  sessions: { folder: string; sessionId: string }[];
  /** OpenOrc's id of the user message to go back to. */
  messageId: string;
  /** The folder Claude ran in: a session names the files inside it relative to it. */
  cwd: string;
  /** Absolute paths of the files to put back. */
  paths: string[];
}

/** By path as Claude keeps it, made absolute: the name of a file's backup, or null for a file that didn't exist. */
type Backups = Map<string, string | null>;

/** What one session's file history says: each user message's snapshot, by the uuid it was sent under, and each file as it was before Claude first edited it. */
interface FileHistory {
  snapshots: Map<string, Backups>;
  firsts: Backups;
}

/** Claude names a backup after the path's sha256 and the version; any other name is not one of its backups. */
const BACKUP_NAME = /^[0-9a-f]{16}@v\d+$/;

/**
 * How each file was before a message, as Claude's file checkpointing kept it. As each user message arrives, Claude
 * records a snapshot naming the backup of every file it has edited so far, as the file is then; and the first time it
 * edits a file, the file as it was before, or that it didn't exist. A file the message's snapshot names goes back to
 * that backup; one Claude first edited from the message on goes back to how it was before that first edit. A file
 * Claude kept no record of, or whose backup is gone, is left out. Null when Claude took no snapshot at the message, as
 * before OpenOrc turned file checkpointing on.
 */
export async function claudeFilesBefore(input: FilesBeforeInput): Promise<FileBefore[] | null> {
  const uuid = claudeMessageUuid(input.messageId);
  const histories = await Promise.all(input.sessions.map(async (session) => fileHistory((await sessionText(session.folder, session.sessionId)) ?? "", input.cwd)));
  const snapshot = histories.map((history) => history.snapshots.get(uuid)).find((found) => found !== undefined);
  if (!snapshot) return null;
  const files: FileBefore[] = [];
  for (const file of input.paths) {
    const name = snapshot.has(file) ? snapshot.get(file) : histories.map((history) => history.firsts.get(file)).find((found) => found !== undefined);
    if (name === undefined) continue;
    const backup = name === null ? null : await backupFile(input.sessions, name);
    if (name === null || backup) files.push({ path: file, backup });
  }
  return files;
}

/** The backup, from the first session that keeps it: a session forked from another keeps the backups it carried on from. */
async function backupFile(sessions: FilesBeforeInput["sessions"], name: string): Promise<string | null> {
  if (!BACKUP_NAME.test(name)) return null;
  for (const { folder, sessionId } of sessions) {
    if (!SESSION_ID.test(sessionId)) continue;
    const file = path.join(folder, "file-history", sessionId, name);
    if (await exists(file)) return file;
  }
  return null;
}

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

/** The session's snapshots and first edits. A snapshot taken again for the same message replaces the earlier one. */
function fileHistory(text: string, cwd: string): FileHistory {
  const history: FileHistory = { snapshots: new Map(), firsts: new Map() };
  for (const raw of text.split("\n")) {
    const line = raw.includes('"file-history-') ? historyLine(raw) : null;
    if (!line) continue;
    const backups: Backups = new Map();
    for (const [key, backup] of Object.entries(line.files)) {
      const found = trackedFile(cwd, key, backup);
      if (!found) continue;
      backups.set(found.file, found.name);
      if (found.first && !history.firsts.has(found.file)) history.firsts.set(found.file, found.name);
    }
    if (line.snapshot) history.snapshots.set(line.snapshot, backups);
  }
  return history;
}

/** A snapshot, with the uuid of the message it was taken at, or the backup Claude took as it began to keep a file; null for any other line. */
function historyLine(raw: string): { snapshot: string | null; files: Record<string, unknown> } | null {
  const line = parse(raw);
  if (line?.["type"] === "file-history-snapshot" && typeof line["messageId"] === "string") {
    const tracked = (line["snapshot"] as { trackedFileBackups?: unknown } | undefined)?.trackedFileBackups;
    return { snapshot: line["messageId"], files: isRecord(tracked) ? tracked : {} };
  }
  if (line?.["type"] === "file-history-delta" && typeof line["trackingPath"] === "string") return { snapshot: null, files: { [line["trackingPath"]]: line["backup"] } };
  return null;
}

/** A file's backup as a line records it: the file's absolute path, the backup's name or null, and whether it is the file before Claude first edited it. */
function trackedFile(cwd: string, key: string, backup: unknown): { file: string; name: string | null; first: boolean } | null {
  if (!isRecord(backup)) return null;
  const name = backup["backupFileName"];
  if (name !== null && typeof name !== "string") return null;
  return { file: path.resolve(cwd, key), name, first: backup["version"] === 1 };
}

function parse(raw: string): Record<string, unknown> | null {
  try {
    const line: unknown = JSON.parse(raw);
    return isRecord(line) ? line : null;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
