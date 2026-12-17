import { constants, existsSync, readdirSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";

/** Claude Code keeps a session at `<folder>/projects/<the folder it ran in>/<id>.jsonl`. */
const sessionFile = (folder: string, project: string, sessionId: string) => path.join(folder, "projects", project, `${sessionId}.jsonl`);

/** The backups Claude Code keeps of the files a session edited, which a rewind puts back. */
const sessionBackups = (folder: string, sessionId: string) => path.join(folder, "file-history", sessionId);

/** Whether the Claude folder keeps the session. */
export function holdsSession(folder: string, sessionId: string): boolean {
  let projects: string[];
  try {
    projects = readdirSync(path.join(folder, "projects"));
  } catch {
    return false;
  }
  return projects.some((project) => existsSync(sessionFile(folder, project, sessionId)));
}

/** Copies a session from one Claude folder to the same place in another; false when the first doesn't keep it. */
export async function copySession(from: string, to: string, sessionId: string): Promise<boolean> {
  for (const project of await readdir(path.join(from, "projects")).catch(() => [] as string[])) {
    const file = sessionFile(from, project, sessionId);
    if (!(await isFile(file))) continue;
    const target = sessionFile(to, project, sessionId);
    // A session already in the folder it is asked for in is resumed where it is.
    if (target === file) return true;
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    // A clone where the disk can make one: a long session runs to tens of megabytes.
    await copyFile(file, target, constants.COPYFILE_FICLONE);
    return true;
  }
  return false;
}

/**
 * Hands a session over to another Claude folder for good, with the file backups a rewind in it reads. One the other
 * folder already keeps is left as it is there.
 */
export async function handOverSession(from: string, to: string, sessionId: string): Promise<void> {
  if (holdsSession(to, sessionId) || !(await copySession(from, to, sessionId))) return;
  const backups = sessionBackups(from, sessionId);
  if (existsSync(backups)) await cp(backups, sessionBackups(to, sessionId), { recursive: true });
}

function isFile(file: string): Promise<boolean> {
  return stat(file).then(
    (entry) => entry.isFile(),
    () => false,
  );
}
