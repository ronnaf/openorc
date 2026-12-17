import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@openorc/db";
import { harnessCatalog, harnessIds, HarnessId } from "@openorc/protocol";
import { z } from "zod";
import { keptAnswers, type Kept } from "./kept-answers.js";
import { loginProbeEnvironment, resolveBinary, type HarnessBinaries, type ShellProbeResult } from "./shell-environment.js";

/** One answer of the login shell, with what it was given and the files it read, each as it stood then. */
export interface KeptShell {
  shell: string;
  /** The environment and folder the shell was started from. */
  inputs: string;
  /** Each file's identity (`identity`), by path. */
  files: Record<string, string>;
  path: string;
  binaries: HarnessBinaries;
  /** The answer before was this same one from these same files: the answer follows from them alone. */
  settled: boolean;
}

const KeptShellShape: z.ZodType<KeptShell> = z.object({
  shell: z.string(),
  inputs: z.string(),
  files: z.record(z.string(), z.string()),
  path: z.string(),
  binaries: z.record(HarnessId, z.string().nullable()),
  settled: z.boolean(),
});

export const keptShell = (db: Db): Kept<KeptShell> => keptAnswers(db, "shell.last", KeptShellShape);

/** zsh's own startup files, which a profile may add at any time: each is watched whether or not it exists. */
const STARTUP = ["zshenv", "zprofile", "zshrc", "zlogin"];

/**
 * compinit's cache of completion functions. A shell started with another fpath (any terminal) rewrites it, and nothing
 * in it sets PATH, so it is not watched: watching it would make every start after a terminal opened wait for the shell.
 */
const completionCache = (file: string) => path.basename(file).startsWith(".zcompdump");

/**
 * The files the shell's answer stands on before it says what it read: the shell itself, zsh's startup files in /etc and
 * in each folder it read one from (HOME, or ZDOTDIR), and path_helper's lists.
 */
async function footing(shell: string, read: Iterable<string>): Promise<string[]> {
  const home = process.env["HOME"] ?? "";
  const sourced = [...read].filter((file) => !completionCache(file));
  const folders = new Set([home, ...sourced.filter((file) => STARTUP.includes(path.basename(file).slice(1))).map((file) => path.dirname(file))]);
  const pathsD = await readdir("/etc/paths.d").catch(() => []);
  return [
    shell,
    ...STARTUP.map((name) => `/etc/${name}`),
    ...[...folders].flatMap((folder) => STARTUP.map((name) => path.join(folder, `.${name}`))),
    "/etc/paths",
    "/etc/paths.d",
    ...pathsD.map((name) => path.join("/etc/paths.d", name)),
    ...sourced,
  ];
}

/** A file as it stands: the same identity means the same content, short of an edit that keeps size and both times. */
async function identity(file: string): Promise<string> {
  try {
    // Exact numbers: a system volume's inodes are past what a double holds.
    const stats = await stat(file, { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch {
    return "missing";
  }
}

async function identities(files: Iterable<string>): Promise<Record<string, string>> {
  const unique = [...new Set(files)];
  const found = await Promise.all(unique.map(identity));
  return Object.fromEntries(unique.map((file, index) => [file, found[index]!]));
}

const sameRecord = (a: Record<string, string | null>, b: Record<string, string | null>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
};

const inputsOf = (shell: string) => JSON.stringify({ env: loginProbeEnvironment(shell), cwd: process.cwd() });

/**
 * Tells the login shell's answer before it gives it. A zsh run says which files it read; its answer follows from those,
 * the environment it starts from, and which files its PATH holds. So the last answer stands while every file it read,
 * and every startup file it could have read, is as it was, and looking each harness up on the answer's PATH finds what
 * the shell found. It is trusted only once two answers in a row came from the same files, which leaves out a profile
 * whose answer moves on its own (a PATH entry made fresh for each shell). What a profile reads by running a program
 * (nvm's default version, say) is not watched: that answer moves when the program's own files change.
 */
export class ShellForesight {
  private last: KeptShell | undefined;

  constructor(private readonly kept: Kept<KeptShell>) {
    this.last = kept.read("");
  }

  /** Notes what the next answer will stand on, before the shell reads it; the function returned keeps that answer. */
  asking(shell: string): (probed: ShellProbeResult) => Promise<void> {
    const before = footing(shell, Object.keys(this.last?.files ?? {})).then(identities);
    return async (probed) => {
      const files = await before;
      const read = probed.read?.filter((file) => !completionCache(file));
      const unseen = (read ?? []).filter((file) => !Object.hasOwn(files, file));
      Object.assign(files, await identities(unseen));
      const answer = { shell, inputs: inputsOf(shell), files, path: probed.path, binaries: probed.binaries };
      const last = this.last;
      const settled =
        read !== undefined &&
        unseen.length === 0 &&
        last !== undefined &&
        last.shell === answer.shell &&
        last.inputs === answer.inputs &&
        last.path === answer.path &&
        sameRecord(last.binaries, answer.binaries) &&
        sameRecord(last.files, answer.files);
      this.last = { ...answer, settled };
      this.kept.write("", this.last);
    };
  }

  /** The answer `shell` will give, or null where something it stands on changed or it cannot be told. */
  async foresee(shell: string): Promise<ShellProbeResult | null> {
    const last = this.last;
    if (!last?.settled || last.shell !== shell || last.inputs !== inputsOf(shell)) return null;
    const [files, found] = await Promise.all([
      identities(Object.keys(last.files)),
      Promise.all(harnessIds.map(async (id) => [id, await resolveBinary(harnessCatalog[id].cli.bin, last.path)] as const)),
    ]);
    if (!sameRecord(files, last.files) || !sameRecord(Object.fromEntries(found), last.binaries)) return null;
    return { path: last.path, binaries: last.binaries };
  }
}
