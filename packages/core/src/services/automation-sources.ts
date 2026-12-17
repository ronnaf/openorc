import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { CommandLaunch } from "@openorc/agents";
import { GitError, pullRequestChecks, run } from "@openorc/git";

/**
 * A pull request as an automation reads it: who opened it, its branch and newest commit, how that commit's checks came
 * out, and when each thing an automation waits for happened.
 */
export type Pull = {
  number: number;
  title: string;
  url: string;
  branch: string;
  sha: string;
  author: string;
  /** The checks that failed on its newest commit, by name. */
  failed: string[];
  /** Whether every check on its newest commit has finished. */
  settled: boolean;
  createdAt: number;
  mergedAt: number | null;
  /** When the last of its newest commit's checks finished, or null with none. */
  checkedAt: number | null;
};

/** Where automations read what happened outside the app. Tests stand in for it. */
export interface AutomationSources {
  /** The project's open pull requests, or the ones merged most lately. */
  pulls(cwd: string, state: "open" | "merged"): Promise<Pull[]>;
  /** A check's command run in the project folder, told when its automation was switched on: the lines it printed. A command that fails says why. */
  check(cwd: string, command: string, since: number): Promise<string[]>;
}

/** One line a check printed: what comes before a tab tells one thing from another, and the rest describes it. A line without a tab is both. */
export function checkFinding(line: string): { id: string; words: string } {
  const tab = line.indexOf("\t");
  return tab > 0 ? { id: line.slice(0, tab), words: line.slice(tab + 1).trim() } : { id: line, words: line };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** A time GitHub printed, or null for none: gh prints a check still running as finishing in the year 1. */
const time = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return at > 0 ? at : null;
};

function checks(rollup: unknown): Pick<Pull, "failed" | "settled" | "checkedAt"> {
  const { failed, running } = pullRequestChecks(rollup);
  // A check run says when it finished; a commit status only when it was posted.
  const finished = (Array.isArray(rollup) ? (rollup as Record<string, unknown>[]) : []).flatMap((check) => time(check.completedAt) ?? time(check.startedAt) ?? []);
  return { failed, settled: running === 0, checkedAt: finished.length > 0 ? Math.max(...finished) : null };
}

function pullOf(item: Record<string, unknown>): Pull | null {
  if (typeof item.number !== "number" || typeof item.url !== "string") return null;
  const author = item.author && typeof item.author === "object" ? text((item.author as { login?: unknown }).login) : "";
  return {
    number: item.number,
    title: text(item.title),
    url: item.url,
    branch: text(item.headRefName),
    sha: text(item.headRefOid),
    author,
    createdAt: time(item.createdAt) ?? 0,
    mergedAt: time(item.mergedAt),
    ...checks(item.statusCheckRollup),
  };
}

/** The pull requests in what `gh pr list --json` printed. One without a number or an address is left out. */
export function pullsFrom(printed: string): Pull[] {
  const listed: unknown = JSON.parse(printed);
  return (Array.isArray(listed) ? (listed as Record<string, unknown>[]) : []).map(pullOf).filter((pull): pull is Pull => pull !== null);
}

/** Why a command did not answer, for the person: what could not be done, and the last thing the command said, or that it ran out of time. */
function explained(what: string, code: number | null, stderr: string): Error {
  const said = stderr.trim().split("\n").at(-1);
  if (code === null && !said) return new Error(`${what}: it did not finish in time.`);
  return new Error(said ? `${what}: ${said}` : `${what}.`);
}

/**
 * A command started in a folder that is gone fails as one whose program is missing does, so the folder is looked for
 * first, and a program that then cannot be found is the one missing.
 */
function assertFolder(cwd: string): void {
  if (!existsSync(cwd)) throw new Error(`The project's folder is missing: ${cwd}`);
}

/** Why gh did not answer, for the person. A gh that is not there says so, not that it ran out of time. */
function ghFailure(what: string, error: unknown): Error {
  if (!(error instanceof GitError)) return error instanceof Error ? error : new Error(String(error));
  if (error.notStarted) return new Error(`${what}: ${error.notStarted === "ENOENT" ? "gh is not installed" : `gh could not start (${error.notStarted})`}.`);
  return explained(what, error.code, error.stderr);
}

/**
 * The shell a check or a trigger program's command runs in: a login bash, as the project's setup script has, so it
 * finds the tools the person's terminal does. Windows has no bash of its own, so there cmd.exe runs the line as written.
 */
export function shellLaunch(command: string, platform: NodeJS.Platform = process.platform, comspec = process.env["ComSpec"]): CommandLaunch {
  if (platform === "win32") return { file: comspec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], options: { windowsHide: true, windowsVerbatimArguments: true } };
  return { file: "/bin/bash", args: ["-lc", command], options: {} };
}

/** A check that prints without end is cut off here; what it printed past this is not read. */
const LINES = 200;
const LINE = 500;

/**
 * A check's command run in the project folder by its shell, given the time its automation was switched on as
 * OPENORC_SINCE: the lines it printed, or why it did not answer. A shell that does not start says so, not that it ran out of time.
 */
export function runCheck({ file, args, options }: CommandLaunch, cwd: string, since: number): Promise<string[]> {
  // Never waiting on a password prompt, and saying why it failed in English, as the app's own git and gh commands do.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", OPENORC_SINCE: new Date(since).toISOString().replace(/\.\d+Z$/, "Z") };
  return new Promise((resolve, reject) => {
    assertFolder(cwd);
    execFile(file, args, { ...options, cwd, env, timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error?.syscall?.startsWith("spawn")) return reject(new Error(`Its check could not start: ${error.message}`));
      if (error) return reject(explained("Its check did not run", typeof error.code === "number" ? error.code : null, String(stderr)));
      resolve(
        String(stdout)
          .split("\n")
          .map((line) => line.trim().slice(0, LINE))
          .filter(Boolean)
          .slice(0, LINES),
      );
    });
  });
}

const FIELDS = "number,title,url,headRefName,headRefOid,author,createdAt,mergedAt";

export const liveAutomationSources: AutomationSources = {
  async pulls(cwd, state) {
    // Open ones come with their checks. Merged ones are asked for by when they last changed, so one that just merged leads.
    const args =
      state === "open" ? ["--state", "open", "--limit", "100", "--json", `${FIELDS},statusCheckRollup`] : ["--state", "merged", "--limit", "30", "--search", "sort:updated-desc", "--json", FIELDS];
    assertFolder(cwd);
    const result = await run("gh", cwd, ["pr", "list", ...args], { timeoutMs: 30_000 }).catch((error: unknown) => {
      throw ghFailure("GitHub's pull requests could not be read", error);
    });
    return pullsFrom(result.stdout);
  },
  check: (cwd, command, since) => runCheck(shellLaunch(command), cwd, since),
};
