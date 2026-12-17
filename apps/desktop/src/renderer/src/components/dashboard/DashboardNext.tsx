import type { WorkEvidence, WorkEvidenceOpens, WorkSuggestion } from "@openorc/protocol";
import { useEffect, useId, useState } from "react";
import { useRpc, useRpcMutation } from "../../lib/client";
import { cn } from "../../lib/cn";
import { proofPills, suggestionsInTurn, withBrief } from "../../lib/dashboard";
import { DASHBOARD_KEPT, dashboardScope } from "../../lib/dashboard-reads";
import { readNewThreadDraft, writeNewThreadDraft } from "../../lib/new-thread-draft";
import { newThread, openPullRequest, openTask, openThread } from "../../lib/router";
import { core } from "../../lib/rpc";
import { useInSpace } from "../../lib/space-queries";
import { AlertCircle, Brain, ChevronRight, GitCommitHorizontal, GitPullRequest, ListTodo, MessageSquare, X } from "../icons";
import { WorkingMark } from "../StateMark";
import { Button, IconButton } from "../ui";
import { SectionHead, useProjectNames } from "./DashboardParts";

/**
 * What is worth doing next in the scoped projects, as the core last worked it out: a few, taken in turn from the
 * projects of the space that shows. Opening the dashboard asks for a fresh look; the core thinks again only when
 * enough has changed, and the list follows when it has.
 */
export function useWorkSuggestions(projectId: string | null): WorkSuggestion[] {
  const inSpace = useInSpace();
  const list = useRpc("suggestions.list", dashboardScope(projectId), DASHBOARD_KEPT);
  useEffect(() => {
    // A look that cannot start leaves the list as it was.
    void Promise.resolve(core.call("suggestions.refresh", dashboardScope(projectId))).catch(() => undefined);
  }, [projectId]);
  return suggestionsInTurn((list.data ?? []).filter((suggestion) => inSpace(suggestion.projectId)));
}

/**
 * Opens New thread in the suggestion's project with its brief written, after any words already waiting there. A brief
 * an earlier Start left there is not written a second time, and gives way to this one when it is one of `others`, the
 * briefs listed beside it: a thread starts from one suggestion. The thread that starts from it takes it off the list.
 */
function start(suggestion: WorkSuggestion, others: string[]) {
  const draft = readNewThreadDraft(suggestion.projectId);
  const prompt = withBrief(draft.prompt, suggestion.prompt, others);
  if (prompt !== draft.prompt) writeNewThreadDraft({ ...draft, prompt });
  newThread(suggestion.projectId);
}

/** Opens what a piece of evidence names: a thread, a task, a pull request's page, or a page on the web. */
function openEvidence(projectId: string, opens: WorkEvidenceOpens) {
  if (opens.what === "thread") openThread(opens.threadId);
  else if (opens.what === "task") openTask(opens.taskId);
  else if (opens.what === "pull") openPullRequest(projectId, opens.number);
  else void window.openorc.openExternal(opens.url);
}

const KIND_ICON: Record<WorkEvidence["kind"], typeof Brain> = {
  session: MessageSquare,
  thread: MessageSquare,
  lesson: Brain,
  decision: Brain,
  task: ListTodo,
  pull: GitPullRequest,
  issue: AlertCircle,
  commit: GitCommitHorizontal,
};
const KIND_WORD: Record<WorkEvidence["kind"], string> = {
  session: "Session",
  thread: "Thread",
  lesson: "Lesson",
  decision: "Decision",
  task: "Task",
  pull: "Pull request",
  issue: "Issue",
  commit: "Commit",
};

/**
 * One thing a suggestion stands on: what it is, then its own name or its kind and what it says for the suggestion. It
 * opens what it names; a note, which opens nothing, is read here.
 */
function EvidenceLine({ item, projectId }: { item: WorkEvidence; projectId: string }) {
  const Icon = KIND_ICON[item.kind];
  const { opens } = item;
  const body = (
    <>
      <Icon size={16} className="dash-evidence-icon" />
      <span className="dash-evidence-text">
        <span className="dash-evidence-title">{item.title}</span>
        <span className="dash-evidence-detail">
          {item.label ? <span className="tabular">{item.label}</span> : KIND_WORD[item.kind]}
          {item.detail ? ` · ${item.detail}` : null}
        </span>
      </span>
    </>
  );
  if (!opens) return <div className="dash-evidence">{body}</div>;
  return (
    <button type="button" className="dash-evidence focus-ring" onClick={() => openEvidence(projectId, opens)}>
      {body}
    </button>
  );
}

/**
 * Work worth starting: what to do, why in a sentence led by its project's name when the list spans several, and a pill
 * for each kind of thing it stands on. The row opens in place to the fuller case and each piece of evidence. A pill
 * opens what it names; one that counts several things, or names a note, opens the row, where they are listed.
 */
function NextRow({ suggestion, project, onStart, onDismiss }: { suggestion: WorkSuggestion; project: string | null; onStart: () => void; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const detail = useId();
  return (
    <div className="dash-next">
      <div className="dash-row dash-next-head">
        <WorkingMark kind="resting" size={18} className="dash-row-mark" />
        <span className="dash-row-text">
          <button type="button" className="dash-next-toggle focus-ring" aria-expanded={open} aria-controls={detail} onClick={() => setOpen(!open)}>
            <span className="dash-row-title">{suggestion.title}</span>
            <ChevronRight size={12} className={cn("dash-next-chevron", open && "rotate-90")} />
          </button>
          <span className="dash-row-line">
            {project ? <span className="dash-project">{project}</span> : null}
            {suggestion.reason}
          </span>
          <span className="dash-proofs">
            {proofPills(suggestion.evidence).map((pill) => {
              const only = pill.items.length === 1 ? pill.items[0]?.opens : null;
              return (
                <button key={pill.label} type="button" className="dash-proof tabular focus-ring" onClick={() => (only ? openEvidence(suggestion.projectId, only) : setOpen(true))}>
                  {pill.label}
                </button>
              );
            })}
          </span>
        </span>
        <span className="dash-row-end">
          <IconButton size="sm" className="dash-next-dismiss" aria-label={`Dismiss ${suggestion.title}`} onClick={onDismiss}>
            <X size={15} />
          </IconButton>
          <Button size="sm" onClick={onStart}>
            Start
          </Button>
        </span>
      </div>
      <div id={detail} hidden={!open} className="dash-next-detail motion-collapse">
        <p className="dash-next-why">{suggestion.why}</p>
        {suggestion.evidence.map((item, index) => (
          <EvidenceLine key={index} item={item} projectId={suggestion.projectId} />
        ))}
      </div>
    </div>
  );
}

/**
 * Work worth starting, each with why and the evidence it stands on: Start opens New thread with its brief written, and
 * a suggestion can be dismissed. Nothing when there is none.
 */
export function NextSection({ projectId, suggestions }: { projectId: string | null; suggestions: WorkSuggestion[] }) {
  const dismiss = useRpcMutation("suggestions.dismiss");
  const projectName = useProjectNames(projectId);
  if (suggestions.length === 0) return null;
  const briefs = suggestions.map((suggestion) => suggestion.prompt);
  return (
    <section>
      <SectionHead>Worth doing next</SectionHead>
      {suggestions.map((suggestion) => (
        <NextRow
          key={suggestion.id}
          suggestion={suggestion}
          project={projectName(suggestion.projectId)}
          onStart={() => start(suggestion, briefs)}
          onDismiss={() => dismiss.mutate({ id: suggestion.id })}
        />
      ))}
    </section>
  );
}
