import type { PrState, PullRequestCheck, PullRequestCheckState, PullRequestChecks, PullRequestReviewDecision, ThreadPullRequest } from "@openorc/protocol";
import { GitError, run } from "./exec.js";

const FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"]);
const RUNNING = new Set(["PENDING", "EXPECTED"]);
export const DECISIONS: Record<string, PullRequestReviewDecision> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" };
const METHODS: Record<string, string> = { MERGE: "--merge", SQUASH: "--squash", REBASE: "--rebase" };
const text = (value: unknown): string => (typeof value === "string" ? value : "");

type RollupItem = Record<string, unknown>;
const isRun = (item: RollupItem): boolean => item.__typename === "CheckRun";

/** How one check stands. One that was skipped, or left neutral, reads as skipped. */
function checkState(item: RollupItem): PullRequestCheckState {
  if (isRun(item) ? item.status !== "COMPLETED" : RUNNING.has(text(item.state))) return "running";
  const outcome = text(isRun(item) ? item.conclusion : item.state);
  if (FAILED.has(outcome)) return "failed";
  if (outcome === "SUCCESS") return "passed";
  return outcome === "CANCELLED" ? "cancelled" : "skipped";
}

/** How long a finished run took; null for one still going, and for a status, which has no end. */
function checkDuration(item: RollupItem): number | null {
  const took = Date.parse(text(item.completedAt)) - Date.parse(text(item.startedAt));
  return Number.isFinite(took) && took >= 0 ? took : null;
}

/**
 * A commit's checks as `statusCheckRollup` lists them. GitHub lists two kinds: a run, finished once its status says
 * so, and a status another service set.
 */
export function pullRequestCheckList(rollup: unknown): PullRequestCheck[] {
  const items = Array.isArray(rollup) ? (rollup as RollupItem[]) : [];
  return items.map((item) => ({
    name: text(item.name) || text(item.context) || "A check",
    workflow: text(item.workflowName) || null,
    state: checkState(item),
    url: text(item.detailsUrl) || text(item.targetUrl) || null,
    durationMs: checkDuration(item),
  }));
}

/** How those checks stand together: how many there are, the failed ones by name, how many still run. */
export function pullRequestChecks(rollup: unknown): PullRequestChecks {
  const list = pullRequestCheckList(rollup);
  return { total: list.length, failed: list.filter((check) => check.state === "failed").map((check) => check.name), running: list.filter((check) => check.state === "running").length };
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
  const printed = await gh(cwd, ["pr", "view", url, "--json", "number,title,url,state,isDraft,reviewDecision,statusCheckRollup,autoMergeRequest,headRefOid"], "The pull request could not be read");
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
    headSha: text(raw.headRefOid),
  };
}

/** Takes a draft pull request out of draft. */
export async function markPullRequestReady(cwd: string, url: string): Promise<void> {
  await gh(cwd, ["pr", "ready", url], "The pull request could not be marked ready");
}

/** The pull request's head is no longer the commit the person looked at. */
export const HEAD_MOVED = "New commits were pushed to this pull request since you looked. Look at them, then merge again.";

/**
 * Merges a pull request the way its repository merges by default, only while its head is still `headSha`. GitHub
 * merges at once whatever it does not block, and one it blocks, as for a review still owed, it merges by itself once
 * that is met, where the repository allows it. A repository that keeps a merge queue chooses the way itself.
 */
export async function mergePullRequest(cwd: string, url: string, headSha: string): Promise<void> {
  const repository = url.replace(/\/pull\/\d+.*$/, "");
  const settings = JSON.parse(await gh(cwd, ["repo", "view", repository, "--json", "viewerDefaultMergeMethod"], "The repository could not be read")) as { viewerDefaultMergeMethod?: string };
  const method = METHODS[settings.viewerDefaultMergeMethod ?? ""];
  await run("gh", cwd, ["pr", "merge", url, "--auto", ...(method ? [method] : []), "--match-head-commit", headSha], { timeoutMs: 30_000 }).catch((error: unknown) => {
    if (error instanceof GitError && /head branch was modified|expected head/i.test(error.stderr)) throw new Error(HEAD_MOVED);
    throw refusal("The pull request could not be merged", error);
  });
}
