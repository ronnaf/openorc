import { checksPassed, type ThreadPullRequest } from "@openorc/protocol";

/** What moves an open pull request on from where it stands. */
export type PullRequestMove = "fix" | "ready" | "merge";

export const MOVE_LABELS: Record<PullRequestMove, string> = { fix: "Fix checks", ready: "Mark ready", merge: "Merge" };

/**
 * Every move an open pull request can take now, the one it needs first leading: failed checks, then leaving draft, then
 * merging. GitHub merges at once whatever it does not block, so the merge is offered only once every check has passed.
 */
export function pullRequestMoves(pull: ThreadPullRequest): PullRequestMove[] {
  if (pull.state !== "open") return [];
  const fix: PullRequestMove[] = pull.checks.failed.length > 0 ? ["fix"] : [];
  if (pull.isDraft) return [...fix, "ready"];
  return pull.autoMerge || !checksPassed(pull.checks) ? fix : ["merge"];
}

export interface PullRequestWords {
  state: string;
  /** How its checks stand, in the bad tone when one failed. Null without checks. */
  checks: { words: string; failing: boolean } | null;
  /** Null once it is merged or closed, when a review no longer moves it. */
  review: string | null;
}

const STATES = { open: "Open", merged: "Merged", closed: "Closed" } as const;
const REVIEWS = { approved: "Approved", changes_requested: "Changes requested", review_required: "Review required" } as const;

function checkWords({ total, failed, running }: ThreadPullRequest["checks"]): PullRequestWords["checks"] {
  if (total === 0) return null;
  const of = (count: number, state: string) => `${count} of ${total} ${total === 1 ? "check" : "checks"} ${state}`;
  if (failed.length > 0) return { words: of(failed.length, "failing"), failing: true };
  if (running > 0) return { words: of(running, "running"), failing: false };
  return { words: total === 1 ? "Check passed" : `${total} checks passed`, failing: false };
}

/** Where a pull request stands, as its row says it. */
export function pullRequestWords(pull: ThreadPullRequest): PullRequestWords {
  if (pull.state !== "open") return { state: STATES[pull.state], checks: null, review: null };
  const waiting = pull.autoMerge ? "Merges when ready" : null;
  const review = pull.reviewDecision ? REVIEWS[pull.reviewDecision] : "No review yet";
  return { state: pull.isDraft ? "Draft" : "Open", checks: checkWords(pull.checks), review: waiting ?? review };
}

/** How long something has run, in its largest whole unit: 40s, 12m, 3h, 2d. */
export function elapsed(since: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return seconds < 86_400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86_400)}d`;
}
