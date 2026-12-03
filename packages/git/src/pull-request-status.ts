import type { PrState, PullRequestChecks, PullRequestReviewDecision, ThreadPullRequest } from "@openorc/protocol";
import { GitError, run } from "./exec.js";

const FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"]);
const RUNNING = new Set(["PENDING", "EXPECTED"]);
const DECISIONS: Record<string, PullRequestReviewDecision> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" };
const METHODS: Record<string, string> = { MERGE: "--merge", SQUASH: "--squash", REBASE: "--rebase" };
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * A commit's checks as `statusCheckRollup` lists them. GitHub lists two kinds: a run, finished once its status says
 * so, and a status another service set.
 */
export function pullRequestChecks(rollup: unknown): PullRequestChecks {
  const items = Array.isArray(rollup) ? (rollup as Record<string, unknown>[]) : [];
  const checks: PullRequestChecks = { total: items.length, failed: [], running: 0 };
  for (const item of items) {
    const isRun = item.__typename === "CheckRun";
    if (isRun ? item.status !== "COMPLETED" : RUNNING.has(text(item.state))) checks.running += 1;
    else if (FAILED.has(text(isRun ? item.conclusion : item.state))) checks.failed.push(text(item.name) || text(item.context) || "A check");
  }
  return checks;
}

/** What gh said in place of an answer, in its own last words. */
function refusal(what: string, error: unknown): Error {
  if (!(error instanceof GitError)) return error instanceof Error ? error : new Error(String(error));
  const said = error.stderr.trim().split("\n").at(-1);
  if (/gh auth login/.test(error.stderr)) return new Error("Sign in to GitHub first: run gh auth login in a terminal.");
  return new Error(said ? `${what}: ${said}` : `${what}.`);
}

async function gh(cwd: string, args: string[], what: string): Promise<string> {
  const result = await run("gh", cwd, args, { timeoutMs: 30_000 }).catch((error: unknown) => {
    throw refusal(what, error);
  });
  return result.stdout;
}

/** A pull request as GitHub has it now, with its checks and whether it merges by itself. */
export async function pullRequestStatus(cwd: string, url: string): Promise<ThreadPullRequest> {
  const printed = await gh(cwd, ["pr", "view", url, "--json", "number,title,url,state,isDraft,reviewDecision,statusCheckRollup,autoMergeRequest"], "The pull request could not be read");
  const raw = JSON.parse(printed) as Record<string, unknown>;
  return {
    number: Number(raw.number),
    title: text(raw.title),
    url: text(raw.url) || url,
    state: text(raw.state).toLowerCase() as PrState,
    isDraft: raw.isDraft === true,
    reviewDecision: DECISIONS[text(raw.reviewDecision)] ?? null,
    checks: pullRequestChecks(raw.statusCheckRollup),
    autoMerge: raw.autoMergeRequest !== null && raw.autoMergeRequest !== undefined,
  };
}

/** Takes a draft pull request out of draft. */
export async function markPullRequestReady(cwd: string, url: string): Promise<void> {
  await gh(cwd, ["pr", "ready", url], "The pull request could not be marked ready");
}

/**
 * Merges a pull request the way its repository merges by default. GitHub merges at once whatever it does not block,
 * and one it blocks, as for a review still owed, it merges by itself once that is met, where the repository allows it.
 * A repository that keeps a merge queue chooses the way itself.
 */
export async function mergePullRequest(cwd: string, url: string): Promise<void> {
  const repository = url.replace(/\/pull\/\d+.*$/, "");
  const settings = JSON.parse(await gh(cwd, ["repo", "view", repository, "--json", "viewerDefaultMergeMethod"], "The repository could not be read")) as { viewerDefaultMergeMethod?: string };
  const method = METHODS[settings.viewerDefaultMergeMethod ?? ""];
  await gh(cwd, ["pr", "merge", url, "--auto", ...(method ? [method] : [])], "The pull request could not be merged");
}
