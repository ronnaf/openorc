import { relativeTime } from "@openorc/client";
import type { Automation, AutomationRun, PullRequestReviewEvent, ThreadActivity, ThreadSummary } from "@openorc/protocol";

/** How something reads at a glance: a few words, and the tone of the mark beside them. */
export type Glance = { words: string; tone: "live" | "ok" | "bad" | "attention" | "muted" | "off" };

const VERDICT: Record<PullRequestReviewEvent, Glance> = {
  approve: { words: "Approved", tone: "ok" },
  request_changes: { words: "Requested changes", tone: "attention" },
  comment: { words: "Commented", tone: "muted" },
};

/** Whether a run is a review its automation started of the pull request that set it off. */
const reviewed = (automation: Pick<Automation, "actions">, run: AutomationRun) => run.pull !== null && automation.actions.some((action) => action.kind === "review");

/**
 * Where a run is: failed, its thread still working or waiting on the person, or ended. A review that posted, or could
 * not, has ended whatever its thread does next. `activity` is its thread's now, for the newest run working there.
 */
function runPhase(run: AutomationRun, activity: ThreadActivity | undefined): "running" | "waiting" | "failed" | "ended" {
  if (run.problem) return "failed";
  if (run.verdict || !activity || activity === "idle") return "ended";
  return activity;
}

/** How one run went, for its line under Runs: a review by the verdict it posted with, or that it was not posted. */
export function runGlance(automation: Pick<Automation, "actions">, run: AutomationRun, activity: ThreadActivity | undefined): Glance {
  const review = reviewed(automation, run);
  switch (runPhase(run, activity)) {
    case "running":
      return { words: review ? "Reviewing" : "Running", tone: "live" };
    case "waiting":
      return { words: "Needs you", tone: "attention" };
    case "failed":
      return { words: review && run.threadId ? "Not posted" : "Failed", tone: "bad" };
    default:
      return run.verdict ? VERDICT[run.verdict] : { words: "Done", tone: "ok" };
  }
}

/**
 * Where an automation stands, for its row: waiting to be turned on, paused or switched off by the app, stuck on a
 * problem, its last run still going or waiting on the person, when its last run was and whether it failed, or watching
 * for its first. `activity` is the last run's thread's now.
 */
export function automationGlance(automation: Automation, activity: ThreadActivity | undefined, now = Date.now()): Glance {
  const run = automation.lastRun;
  if (automation.proposed) return { words: "Draft", tone: "attention" };
  if (!automation.enabled) return automation.problem ? { words: "Switched off", tone: "bad" } : { words: "Paused", tone: "off" };
  if (automation.problem) return { words: "Needs you", tone: "attention" };
  if (!run) return { words: automation.trigger.kind === "program" ? "Listening" : "Watching", tone: "ok" };
  const phase = runPhase(run, activity);
  if (phase === "running") return { words: reviewed(automation, run) ? `Reviewing #${run.pull}` : "Running", tone: "live" };
  if (phase === "waiting") return { words: "Needs you", tone: "attention" };
  const ago = relativeTime(run.at, now);
  return phase === "failed" ? { words: `Failed ${ago}`, tone: "bad" } : { words: `Ran ${ago}`, tone: "ok" };
}

/**
 * Where the thread drafting an automation a person described stands, while it has written none: drafting, waiting on
 * them, stopped by an error, or done with its turn, which leaves the next word to them.
 */
export function draftingGlance(thread: Pick<ThreadSummary, "activity" | "session"> | null | undefined): Glance {
  if (!thread || thread.activity === "running") return { words: "Drafting", tone: "live" };
  if (thread.session.status === "error") return { words: "Failed", tone: "bad" };
  return { words: "Needs you", tone: "attention" };
}

/** Runs a day over the last `days` days, oldest first, with whether any failed that day. */
export function runDays(history: readonly { at: number; failed: boolean }[], days: number, now = Date.now()): { day: number; count: number; failed: boolean }[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const buckets = Array.from({ length: days }, (_, index) => {
    const day = new Date(today);
    day.setDate(today.getDate() - (days - 1 - index));
    return { day: day.getTime(), count: 0, failed: false };
  });
  for (const run of history) {
    const at = new Date(run.at);
    at.setHours(0, 0, 0, 0);
    const bucket = buckets.find((each) => each.day === at.getTime());
    if (!bucket) continue;
    bucket.count += 1;
    bucket.failed ||= run.failed;
  }
  return buckets;
}
