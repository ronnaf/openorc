import type { FileBefore } from "@openorc/agents";
import { conversation, rewinds, runs as runRepo, subagents, type Db } from "@openorc/db";
import { git } from "@openorc/git";
import { DEFAULT_CLAUDE_ACCOUNT, isHarnessId, rewindableRun, type RewindPreview, type Run, type Thread } from "@openorc/protocol";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunService } from "./runs.js";
import type { ClaudeFolder } from "./thread-session.js";

/** Claude's tools that write a file, by the field each names it in. */
const FILE_TOOLS: Record<string, string> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/** A file outside the folder as a rewind puts it back: what it held before the message, or null when it didn't exist. */
export interface OutsideFile {
  path: string;
  content: Buffer | null;
}

export interface OutsideFilesInput {
  db: Db;
  runs: Pick<RunService, "rewindFiles">;
  claudeFolder?: ClaudeFolder | undefined;
  thread: Thread;
  /** The conversation's folder, whose files its checkpoints put back. */
  folder: string;
  /** The user message to go back to: the event it was recorded as, its run, and OpenOrc's id for it. */
  message: { eventId: number; runId: string; messageId: string };
}

/** The files Claude's own tools changed outside the folder from a message on: those its backups put back, and those it kept no copy of, which stay as they are. */
export interface OutsideFiles {
  files: FileBefore[];
  stays: string[];
}

const NONE: OutsideFiles = { files: [], stays: [] };

/**
 * The files Claude's Edit, Write, MultiEdit and NotebookEdit calls, its subagents' too, changed outside the
 * conversation's folder from the message on, as Claude's backups have them before it. Inside the folder the
 * checkpoints put files back, a command's changes too. A file Claude kept no copy of stays as it is, as every one does
 * when Claude kept no backups then, as before OpenOrc turned them on.
 */
export async function outsideFilesBefore({ db, runs, claudeFolder, thread, folder, message }: OutsideFilesInput): Promise<OutsideFiles> {
  const shown = conversation(db, thread.id).flatMap(({ run }) => (rewindableRun(thread, run) ? [run] : []));
  const from = shown.findIndex((run) => run.id === message.runId);
  const first = shown[from];
  if (!first || !isHarnessId(first.agent) || !claudeFolder) return NONE;
  const own = new Map(shown.slice(from).map((run) => [run.id, run]));
  for (const run of subagentRuns(db, thread.id, own)) own.set(run.id, run);
  const paths = await editedOutside(db, message.eventId, own, folder);
  if (!paths.size) return NONE;
  const files =
    (await runs.rewindFiles(first.agent, {
      sessions: sessionsOf(own.values(), claudeFolder),
      messageId: message.messageId,
      cwd: first.workingDirectory ?? folder,
      paths: [...paths],
    })) ?? [];
  const kept = new Set(files.map((file) => file.path));
  return { files, stays: [...paths].filter((file) => !kept.has(file)) };
}

/** The runs of the subagents `own` runs started, at any depth, that the conversation still shows. */
function subagentRuns(db: Db, threadId: string, own: Map<string, Run>): Run[] {
  return subagents.forRoot(db, threadId).flatMap((row) => {
    const run = own.has(row.hostRunId) ? runRepo.get(db, row.runId) : null;
    return run ? [run] : [];
  });
}

/** The files Claude's file tools named in `own` runs from event `fromEventId` on that lie outside `folder`, made absolute. */
async function editedOutside(db: Db, fromEventId: number, own: Map<string, Run>, folder: string): Promise<Set<string>> {
  const roots = [folder, await realpath(folder).catch(() => folder)];
  const paths = new Set<string>();
  for (const call of rewinds.toolCalls(db, [...own.keys()], fromEventId)) {
    const run = own.get(call.runId);
    const field = FILE_TOOLS[call.name];
    const named = field ? (call.input as Record<string, unknown> | null)?.[field] : undefined;
    if (!run || typeof named !== "string" || !named) continue;
    const file = path.resolve(run.workingDirectory ?? folder, named);
    const real = await realFile(file);
    if (!roots.some((root) => within(root, file) || within(root, real))) paths.add(file);
  }
  return paths;
}

/** Each session the runs worked in, once, with its Claude account's config folder. */
function sessionsOf(runs: Iterable<Run>, claudeFolder: ClaudeFolder): { folder: string; sessionId: string }[] {
  const sessions = new Map<string, { folder: string; sessionId: string }>();
  for (const run of runs) {
    const session = run.externalSessionId ? { folder: claudeFolder(run.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT, run.externalSessionId), sessionId: run.externalSessionId } : null;
    if (session) sessions.set(`${session.folder}\0${session.sessionId}`, session);
  }
  return [...sessions.values()];
}

/** What putting each file back changes, in lines as Git counts them; a file already as it was is left out. */
export async function outsideChanges(files: FileBefore[], cwd: string): Promise<RewindPreview["outside"]> {
  const changes = await Promise.all(
    files.map(async (file) => {
      const now = (await exists(file.path)) ? file.path : "/dev/null";
      const before = file.backup ?? "/dev/null";
      if (now === before) return [];
      const stat = await git(cwd, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--numstat", "--", now, before], { okCodes: [0, 1] });
      const [added, removed] = stat.stdout.split("\t");
      return stat.stdout ? [{ path: file.path, added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) }] : [];
    }),
  );
  return changes.flat();
}

/**
 * Reads every backup and every file as it is now, and checks that each file that differs can be written, so a backup
 * gone missing or a read-only file stops the rewind before anything changes; only the files that differ come back.
 */
export async function readOutside(files: FileBefore[]): Promise<OutsideFile[]> {
  const read = await Promise.all(
    files.map(async (file) => {
      const content = file.backup ? await readFile(file.backup) : null;
      const now = await readFile(file.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const same = content === null ? now === null : now !== null && content.equals(now);
      if (!same) await assertWritable(file.path, now !== null && content !== null);
      return same ? [] : [{ path: file.path, content }];
    }),
  );
  return read.flat();
}

/** Refuses a file that can't be put back: one to overwrite that can't be written, or one to create or remove in a folder that can't be. */
async function assertWritable(file: string, overwrite: boolean): Promise<void> {
  const target = overwrite ? file : await closestExisting(path.dirname(file));
  const writable = await access(target, constants.W_OK).then(
    () => true,
    () => false,
  );
  if (!writable) throw new Error(`Couldn't put back ${homeShort(file)}: ${overwrite ? "it's" : "its folder is"} read-only.`);
}

/** A path with the home folder as `~`, as the person reads it. */
function homeShort(file: string): string {
  const home = os.homedir();
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

/** Puts each file back whole: writes what it held, or removes one that didn't exist then. */
export async function writeOutside(files: OutsideFile[]): Promise<void> {
  for (const file of files) {
    if (file.content === null) {
      await rm(file.path, { force: true });
      continue;
    }
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content);
  }
}

/** The closest file or folder at or above `file` that exists. */
async function closestExisting(file: string): Promise<string> {
  for (let at = file; ; at = path.dirname(at)) if ((await exists(at)) || path.dirname(at) === at) return at;
}

/** Where `file` really is, through any link above it, though it may not exist. */
async function realFile(file: string): Promise<string> {
  const found = await closestExisting(file);
  return path.join(await realpath(found).catch(() => found), path.relative(found, file));
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );
