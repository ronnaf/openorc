import { Menu } from "@base-ui/react/menu";
import { publishView, pullRequestNumber, threadGitActions } from "@openorc/client";
import { FIX_FAILED_CHECKS_PROMPT, harnessName, type Project, type ThreadPullRequest as PullRequest, type ThreadSummary } from "@openorc/protocol";
import { useState } from "react";
import { ChevronRight, CircleCheck, Copy, ExternalLink, FileDiff, GitMerge, GitPullRequest, Hammer, MoreHorizontal } from "../../components/icons";
import { menuItem, menuPopup, menuSeparator } from "../../components/menu";
import { DiffStat } from "../../components/PanelBar";
import { CoversPreview } from "../../lib/browser-preview";
import { useRpc, useRpcMutation } from "../../lib/client";
import { cn } from "../../lib/cn";
import { useLayout } from "../../lib/layout";
import { useThreadMutationPending } from "../../lib/thread-mutations";
import { floatingGround } from "../../lib/use-anchor-ground";
import { ThreadPullRequest } from "../ThreadPullRequest";
import { OverviewRow, OverviewSection, RowLead, overviewRow } from "./OverviewParts";
import { MOVE_LABELS, pullRequestMoves, pullRequestWords, type PullRequestMove } from "./overview-words";

const here = (thread: ThreadSummary) => thread.owner?.brain !== "hosted";

/** The thread's pull request as GitHub has it now, read again each minute. A cloud thread's is not read from this computer. */
export function useThreadPull(thread: ThreadSummary) {
  return useRpc("threads.pullRequest", { id: thread.id }, { enabled: here(thread) && Boolean(thread.prUrl), refetchInterval: 60_000 });
}

export interface PullRequestMoves {
  /** What the pull request can take now, the one it needs first leading. */
  moves: PullRequestMove[];
  run: (move: PullRequestMove) => void;
  /** Why a move waits, when it does. */
  held: (move: PullRequestMove) => string | undefined;
  pending: boolean;
}

/** Runs one of the page's actions: the failure said before it goes as it starts, and its own is said if it fails. */
export type Attempt = <P>(mutate: (params: P, options: { onError: (error: Error) => void }) => void, params: P) => void;

/** The page's latest failed action, said until the next one starts. */
export function useLatestFailure(): { failure: string | null; attempt: Attempt } {
  const [failure, setFailure] = useState<string | null>(null);
  const attempt: Attempt = (mutate, params) => {
    setFailure(null);
    mutate(params, { onError: (error) => setFailure(error.message) });
  };
  return { failure, attempt };
}

/** The moves of the thread's pull request: GitHub's own for ready and merge, and its agent's for failed checks. */
export function usePullRequestMoves(thread: ThreadSummary, pull: PullRequest | null | undefined, attempt: Attempt): PullRequestMoves {
  const ready = useRpcMutation("threads.pullRequestReady");
  const merge = useRpcMutation("threads.pullRequestMerge");
  const fix = useRpcMutation("threads.send");
  const working = thread.activity !== "idle";
  const run = (move: PullRequestMove) => {
    if (!pull) return;
    if (move === "ready") attempt(ready.mutate, { id: thread.id });
    else if (move === "merge") attempt(merge.mutate, { id: thread.id, headSha: pull.headSha });
    else attempt(fix.mutate, { id: thread.id, text: `${FIX_FAILED_CHECKS_PROMPT}\n\n${pull.url}\nFailed: ${pull.checks.failed.join(", ")}` });
  };
  return {
    moves: pull ? pullRequestMoves(pull) : [],
    run,
    held: (move) => (move === "fix" && working ? `Wait for ${harnessName(thread.agent)} to finish.` : undefined),
    pending: ready.isPending || merge.isPending || fix.isPending,
  };
}

/** Opening a pull request for a thread that has none, once its branch is on origin: publishView's step, as Commits offers it. */
function useNewPullRequest(thread: ThreadSummary, project: Project) {
  const wanted = here(thread) && !thread.prUrl;
  const team = Boolean(thread.teamInstanceId);
  const info = useRpc("system.info", {}, { enabled: wanted });
  const push = useRpc("git.threadPushState", { threadId: thread.id }, { enabled: wanted, refetchInterval: 8000 });
  const pr = useRpcMutation("review.createThreadPr");
  const threadPending = useThreadMutationPending(thread.id);
  const view = publishView({
    thread,
    project,
    uncommitted: { files: 0 },
    push: { state: push.data, error: push.error?.message ?? null },
    gh: info.data?.gh.installed,
    team: threadGitActions(team),
    running: pr.isPending ? "pr" : null,
    offline: null,
  });
  const step = wanted && view.pullRequest?.kind !== "exists" ? view.pullRequest : null;
  return { step, pr, busy: pr.isPending || (team && threadPending) };
}

/**
 * What the thread changed and where that stands on GitHub: its files, opening Changes, then its pull request with its
 * checks and review, or the way to open one. Nothing while there is neither.
 */
export function OverviewChanges({ thread, project, pull, moves }: { thread: ThreadSummary; project: Project; pull: PullRequest | null | undefined; moves: PullRequestMoves }) {
  const changes = useRpc("review.threadChanges", { threadId: thread.id }, { enabled: here(thread), refetchInterval: 8000 });
  const opening = useNewPullRequest(thread, project);
  const totals = changes.data?.totals;
  const files = totals?.files ?? 0;
  if (files === 0 && !thread.prUrl && !opening.step) return null;
  return (
    <OverviewSection label="Changes">
      {totals && files > 0 ? (
        <button type="button" className={cn(overviewRow, "group")} onClick={() => useLayout.getState().openThreadPanel(thread.id, "changes")}>
          <RowLead>
            <FileDiff size={16} />
          </RowLead>
          <span>{files === 1 ? "1 file" : `${files} files`}</span>
          <DiffStat add={totals.insertions} del={totals.deletions} />
          <span className="flex-1" />
          <ChevronRight size={14} className="mr-2 shrink-0 text-ink-3 group-hover:text-ink" />
        </button>
      ) : null}
      {thread.prUrl ? <PullRequestRow url={thread.prUrl} state={thread.prState} pull={pull} moves={moves} /> : null}
      {opening.step ? (
        <OverviewRow>
          <RowLead>
            <GitPullRequest size={16} />
          </RowLead>
          <span className="min-w-0 flex-1 truncate">No pull request yet</span>
          <ThreadPullRequest thread={thread} project={project} pr={opening.pr} step={opening.step} busy={opening.busy} onOpened={() => {}} />
        </OverviewRow>
      ) : null}
    </OverviewSection>
  );
}

const STATES = { open: "Open", merged: "Merged", closed: "Closed" } as const;
const MOVE_ICONS = { fix: Hammer, ready: CircleCheck, merge: GitMerge } as const;

/** Where the pull request stands, in one quiet line: its state, its checks, its review. Its state alone until GitHub answers. */
function PullRequestStanding({ state, pull }: { state: ThreadSummary["prState"]; pull: PullRequest | null | undefined }) {
  if (!pull) return <>{state ? STATES[state] : null}</>;
  const { state: standing, checks, review } = pullRequestWords(pull);
  return (
    <>
      {standing}
      {checks ? (
        <>
          {" · "}
          <span className={cn(checks.failing && "text-bad")} data-tip={checks.failing ? pull.checks.failed.join(", ") : undefined}>
            {checks.words}
          </span>
        </>
      ) : null}
      {review ? ` · ${review}` : null}
    </>
  );
}

function PullRequestRow({ url, state, pull, moves }: { url: string; state: ThreadSummary["prState"]; pull: PullRequest | null | undefined; moves: PullRequestMoves }) {
  const number = pull?.number ?? pullRequestNumber(url);
  return (
    <OverviewRow tall>
      <RowLead>
        <GitPullRequest size={16} />
      </RowLead>
      <button type="button" className="flex min-w-0 flex-1 flex-col gap-0.5 text-left" data-tip="Open on GitHub" onClick={() => window.openorc.openExternal(url)}>
        <span className="truncate">
          {pull?.title ?? "Pull request"} {number === null ? null : <span className="text-ink-3">#{number}</span>}
        </span>
        <span className="truncate text-xs text-ink-3">
          <PullRequestStanding state={state} pull={pull} />
        </span>
      </button>
      <PullRequestMenu url={url} moves={moves} />
    </OverviewRow>
  );
}

function PullRequestMenu({ url, moves }: { url: string; moves: PullRequestMoves }) {
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Pull request actions"
        className="grid size-7 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-surface-2 hover:text-ink aria-expanded:bg-surface-2 aria-expanded:text-ink"
      >
        <MoreHorizontal size={16} />
      </Menu.Trigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={4} align="end" collisionPadding={8}>
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <Menu.Item className={menuItem} onClick={() => window.openorc.openExternal(url)}>
              <ExternalLink size={15} /> Open on GitHub
            </Menu.Item>
            <Menu.Item className={menuItem} onClick={() => void navigator.clipboard.writeText(url)}>
              <Copy size={15} /> Copy link
            </Menu.Item>
            {moves.moves.length > 0 ? <Menu.Separator className={menuSeparator} /> : null}
            {moves.moves.map((move) => {
              const Icon = MOVE_ICONS[move];
              return (
                <Menu.Item key={move} className={menuItem} disabled={moves.pending || Boolean(moves.held(move))} data-tip={moves.held(move)} onClick={() => moves.run(move)}>
                  <Icon size={15} /> {MOVE_LABELS[move]}
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
