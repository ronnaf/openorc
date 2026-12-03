import { z } from "zod";
import type { PrState } from "./domain.js";
import type { PullRequestReviewDecision } from "./pull-requests.js";

/** How a pull request's checks stand on its newest commit: how many there are, the failed ones by name, how many still run. */
export interface PullRequestChecks {
  total: number;
  failed: string[];
  running: number;
}

/** Every check has finished and none failed, which a pull request with no checks also meets. */
export const checksPassed = (checks: PullRequestChecks): boolean => checks.failed.length === 0 && checks.running === 0;

/** A thread's pull request as its Overview shows it: where it stands on GitHub, and what can move it on. */
export interface ThreadPullRequest {
  number: number;
  title: string;
  url: string;
  state: PrState;
  isDraft: boolean;
  reviewDecision: PullRequestReviewDecision | null;
  checks: PullRequestChecks;
  /** GitHub merges it by itself once its requirements are met. */
  autoMerge: boolean;
}

/** A file the thread's agent created, by its absolute path, and when. */
export interface ThreadOutput {
  path: string;
  createdAt: number;
}

/** A process listening on a port from inside the thread's folder, such as a dev server. */
export interface ThreadServer {
  pid: number;
  port: number;
  /** What serves it, as a person names it: Vite, Next.js, or the program's own name. */
  name: string;
  command: string;
  startedAt: number;
  memoryBytes: number;
}

const thread = z.object({ id: z.string() }).strict();

export const threadOverviewRpcParams = {
  /** The thread's pull request as GitHub has it now. Null without one. */
  "threads.pullRequest": thread,
  /** Takes the thread's draft pull request out of draft. */
  "threads.pullRequestReady": thread,
  /** Merges the thread's pull request, now when it can be, else once its requirements are met. */
  "threads.pullRequestMerge": thread,
  /** The files the thread's agent created that are still there, newest first. */
  "threads.outputs": thread,
  /** What listens on a port from inside the thread's folder on this computer. */
  "threads.servers": thread,
  "threads.stopServer": z.object({ id: z.string(), pid: z.number().int().positive() }).strict(),
};

export interface ThreadOverviewRpcResults {
  "threads.pullRequest": ThreadPullRequest | null;
  "threads.pullRequestReady": null;
  "threads.pullRequestMerge": null;
  "threads.outputs": ThreadOutput[];
  "threads.servers": ThreadServer[];
  "threads.stopServer": null;
}
