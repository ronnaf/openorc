import { lazy, Suspense, useMemo, useRef, useState, type ReactNode } from "react";
import { patchFiles, type PullRequestDetail, type PullRequestReview, type PullRequestThreads } from "@openorc/protocol";
import type { CommentDraft, DiffNote } from "./DiffView";
import { ExternalLink, RefreshCw } from "./icons";
import { PullRequestOverview } from "./PullRequestOverview";
import { PullRequestReviewBar } from "./PullRequestReviewBar";
import { PullRequestThreadNote } from "./PullRequestThreadNote";
import { ThreadMedia } from "./ThreadImages";
import { Button, Empty, IconButton, Tooltip } from "./ui";
import { invalidateTags, queryClient, useRpc, useRpcMutation } from "../lib/client";
import { cn } from "../lib/cn";
import { useOrclings } from "../lib/orclings";
import { diffComment, draftAuthor } from "../lib/pull-requests";
import { useModelCatalog } from "../lib/use-model-catalog";
import "./pull-request-page.css";

const DiffView = lazy(() => import("./DiffView").then((m) => ({ default: m.DiffView })));

type Diff = { data: { patch: string } | undefined; error: Error | null; refetch: () => unknown };

/** What stands under the files' name while there are no files to list: they are loading, couldn't load, or there are none. */
function FilesNote({ diff }: { diff: Diff }) {
  if (diff.error) {
    return (
      <p role="alert" className="pull-files-note text-ink-3">
        The changes couldn’t load. {diff.error.message}
        <Button size="sm" onClick={() => void diff.refetch()}>
          Try again
        </Button>
      </p>
    );
  }
  if (!diff.data) return <div className="pull-files-loading" aria-label="Loading changes" />;
  return diff.data.patch.trim() ? null : <p className="pull-files-note text-ink-4">This pull request changes no files.</p>;
}

const NO_THREADS: PullRequestThreads = { threads: [], faces: {} };

/**
 * The conversations already on GitHub, each where the changes show it: under its line, or over its file's code once
 * its lines have changed. Those on files the pull request no longer changes are left for the page to list, and every
 * one is while the changes couldn't load.
 */
function useConversations(projectId: string, number: number, diff: Diff) {
  const patch = diff.data?.patch;
  const unshown = !diff.data && diff.error !== null;
  const { threads, faces: theirs } = useRpc("pulls.threads", { projectId, number }).data ?? NO_THREADS;
  // Someone who answers may be pictured only among the pull request's own people.
  const known = useRpc("pulls.activity", { projectId, number }).data?.faces;
  return useMemo(() => {
    const faces = { ...known, ...theirs };
    const changed = new Set(patch === undefined ? [] : patchFiles(patch).map((file) => file.path));
    const note = (thread: PullRequestThreads["threads"][number], named: boolean) => <PullRequestThreadNote projectId={projectId} thread={thread} faces={faces} named={named} />;
    const notes: DiffNote[] = threads.map((thread) => ({ id: thread.id, path: thread.path, line: thread.outdated ? null : thread.line, side: thread.side, content: note(thread, false) }));
    // Until the changes are here there is no telling which files they leave out, and changes that couldn't load show none.
    const elsewhere = threads.filter((thread) => (patch === undefined ? unshown : !changed.has(thread.path)));
    return { notes, elsewhere: elsewhere.map((thread) => ({ id: thread.id, content: note(thread, true) })) };
  }, [threads, theirs, known, patch, unshown, projectId]);
}

/**
 * What scrolls as a whole: the pull request's heading, description, activity and standing, then its files with the
 * draft review's comments and GitHub's own conversations on them. A comment is on the commit whose diff it was
 * started on, even when the diff refreshes to newer commits while it is being written.
 */
function PullRequestSheet({ projectId, pull, review }: { projectId: string; pull: PullRequestDetail; review: PullRequestReview | null }) {
  const key = { projectId, number: pull.number };
  const diff = useRpc("pulls.diff", key);
  const { notes, elsewhere } = useConversations(projectId, pull.number, diff);
  const models = useModelCatalog();
  const orclings = useOrclings();
  const addComment = useRpcMutation("pulls.review.comment");
  const removeComment = useRpcMutation("pulls.review.removeComment");
  const [draft, setDraft] = useState<{ location: CommentDraft; commitId: string } | null>(null);
  const files = useRef<HTMLHeadingElement>(null);
  const drafts = review?.comments;
  const comments = useMemo(() => (drafts ?? []).map(diffComment), [drafts]);
  const authors = new Map((drafts ?? []).map((comment) => [comment.id, draftAuthor(comment.author, models.data, orclings)]));
  const error = addComment.error ?? removeComment.error;
  const headSha = diff.data?.headSha;
  const submitDraft = (body: string) => {
    if (!draft) return;
    const { path, startLine, startSide, line, side, lineText } = draft.location;
    addComment.mutate({ ...key, commitId: draft.commitId, path, startLine, startSide, line, side, lineText, body }, { onSuccess: () => setDraft(null) });
  };

  const lead: ReactNode = (
    <div className="pull-lead">
      <PullRequestOverview projectId={projectId} pull={pull} review={review} onShowFiles={() => files.current?.scrollIntoView({ block: "start", behavior: "smooth" })} />
      {elsewhere.length > 0 ? (
        <section className="pull-section" aria-label={diff.data ? "Conversations on files no longer changed" : "Conversations"}>
          <h2 className="pull-section-name">{diff.data ? "On files no longer changed" : "Conversations"}</h2>
          {elsewhere.map((thread) => (
            <div key={thread.id}>{thread.content}</div>
          ))}
        </section>
      ) : null}
      <h2 ref={files} className="pull-files-name">
        Files changed <span className="text-ink-4 tabular">{pull.changedFiles}</span>
      </h2>
      <FilesNote diff={diff} />
    </div>
  );
  return (
    <ThreadMedia scopeKey={`pull:${projectId}:${pull.number}`}>
      <div className="pull-page">
        <Suspense fallback={<div className="h-full overflow-auto">{lead}</div>}>
          <DiffView
            patch={diff.data?.patch ?? ""}
            lead={lead}
            comments={comments}
            notes={notes}
            arrive="open"
            commentRanges
            draft={draft?.location ?? null}
            onRequestComment={headSha ? (location) => setDraft({ location, commitId: headSha }) : undefined}
            onSubmitDraft={submitDraft}
            onCancelDraft={() => setDraft(null)}
            onRemoveComment={(id) => removeComment.mutate({ ...key, id })}
            commentState={(id) => ({ label: "draft", author: authors.get(id) ?? "You", removeDisabled: removeComment.isPending })}
          />
        </Suspense>
      </div>
      {error ? (
        <p role="alert" className="pull-edge shrink-0 py-2 text-sm text-bad break-words">
          {error.message}
        </p>
      ) : null}
    </ThreadMedia>
  );
}

/**
 * One pull request, wherever it is shown: what it is and where it stands, its changes, the reviewer who drafts the
 * review, and the draft itself. Nothing reaches GitHub until you submit.
 */
export function PullRequestPage({ projectId, number }: { projectId: string; number: number }) {
  const pull = useRpc("pulls.get", { projectId, number });
  const review = useRpc("pulls.review.get", { projectId, number });
  if (pull.error) {
    return (
      <Empty title="This pull request couldn’t load" action={<Button onClick={() => void pull.refetch()}>Try again</Button>}>
        {pull.error.message}
      </Empty>
    );
  }
  if (!pull.data) return <div className="document-skeleton" aria-label="Loading pull request" />;
  return (
    <>
      <PullRequestSheet projectId={projectId} pull={pull.data} review={review.data ?? null} />
      <PullRequestReviewBar projectId={projectId} pull={pull.data} review={review.data ?? null} />
    </>
  );
}

/** What the bar over a pull request offers: its page on GitHub, and a fresh read of it. */
export function PullRequestActions({ projectId, number }: { projectId: string; number: number }) {
  const pull = useRpc("pulls.get", { projectId, number });
  const url = pull.data?.url;
  function refresh() {
    invalidateTags(["pulls", "pull-reviews"], { immediate: true });
    void queryClient.refetchQueries({ queryKey: ["pulls.media", { projectId }], type: "active", predicate: (query) => query.state.status === "error" });
  }
  return (
    <>
      {url ? (
        <Tooltip label="Open on GitHub">
          <IconButton aria-label="Open on GitHub" onClick={() => window.openorc.openExternal(url)}>
            <ExternalLink size={15} />
          </IconButton>
        </Tooltip>
      ) : null}
      <Tooltip label="Refresh">
        <IconButton aria-label="Refresh pull request" onClick={refresh}>
          <RefreshCw size={15} className={cn(pull.isFetching && "animate-spin")} />
        </IconButton>
      </Tooltip>
    </>
  );
}
