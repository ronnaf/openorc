import { relativeTime, triggerWords } from "@openorc/client";
import type { Automation, AutomationRun, AutomationRuns } from "@openorc/protocol";
import { WorkingMark } from "../components/StateMark";
import { ArrowUpRight } from "../components/icons";
import { StatusDot, TextButton } from "../components/ui";
import { runDays, runGlance, type Glance } from "../lib/automation-state";
import { useRpc } from "../lib/client";
import { cn } from "../lib/cn";
import { openThread } from "../lib/router";

/** How far back the page shows when it ran, a bar a day. */
export const RUN_DAYS = 30;

/** A glance's mark: the working mark while it runs, else a dot in its tone; none while it is paused. */
export function GlanceMark({ glance }: { glance: Glance }) {
  if (glance.tone === "live") return <WorkingMark size={14} />;
  if (glance.tone === "off") return null;
  return <StatusDot tone={glance.tone} />;
}

/** "10:42" for a time today, else its day, "Dec 3". */
function sinceWords(at: number, now = Date.now()): string {
  const when = new Date(at);
  if (when.toDateString() === new Date(now).toDateString()) return when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return when.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** What it has been doing before its first run, in the words of what it watches. */
function watchingWords(automation: Automation, since: number): string {
  const { trigger } = automation;
  const from = sinceWords(since);
  if (trigger.kind === "program") return `Listening since ${from}.`;
  if (trigger.kind === "task_created") return `Watching for new tasks since ${from}.`;
  if (trigger.kind === "check") return `Checking since ${from}.`;
  return `Watching pull requests since ${from}.`;
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** Its runs over the last month, a bar a day, a day with a failed run in the bad tone. */
function RunChart({ history }: { history: AutomationRuns["history"] }) {
  const days = runDays(history, RUN_DAYS);
  const failed = history.filter((run) => run.failed).length;
  const tallest = Math.max(2, ...days.map((day) => day.count));
  return (
    <>
      <div className="automation-pulse-head">
        <span>{[plural(history.length, "run"), failed > 0 ? `${failed} failed` : null].filter(Boolean).join(" · ")}</span>
        <span className="text-ink-4">Last {RUN_DAYS} days</span>
      </div>
      <div className="automation-pulse-bars" role="img" aria-label={`${plural(history.length, "run")} in the last ${RUN_DAYS} days`}>
        {days.map((day) => (
          <span
            key={day.day}
            className="automation-pulse-bar"
            data-empty={day.count === 0 || undefined}
            data-failed={day.failed || undefined}
            data-tip={`${sinceWords(day.day)}: ${plural(day.count, "run")}`}
            style={day.count > 0 ? { height: `${(day.count / tallest) * 100}%` } : undefined}
          />
        ))}
      </div>
    </>
  );
}

/**
 * How it watches. A program has a watch of its own, which says whether it listens and `since` when; any other watches
 * while it is on with no `problem`, and a program's problem is its own panel's to say.
 */
function useWatching(automation: Automation) {
  const program = automation.trigger.kind === "program" ? automation.trigger : null;
  const watch = useRpc("automations.trigger", { id: program?.id ?? "" }, { enabled: Boolean(program) && automation.enabled }).data;
  const problem = program ? null : automation.problem;
  const listening = program ? watch?.state === "listening" && watch.since !== null : automation.enabled && !problem;
  return { problem, listening, since: watch?.since };
}

/**
 * How it is doing, under its name: why it can't look, then its runs over the last month, or, before its first, since
 * when it watches. A program's own panel says why it is not running, where its values are added.
 */
export function AutomationPulse({ automation, history }: { automation: Automation; history: AutomationRuns["history"] | undefined }) {
  const { problem, listening, since } = useWatching(automation);
  if (!history || automation.proposed) return null;
  const waiting = history.length === 0 && listening && automation.watchingSince !== null;
  if (!problem && history.length === 0 && !waiting) return null;
  return (
    <section className="automation-pulse" aria-label="How it is doing">
      {problem ? (
        <p className={cn("automation-pulse-line", automation.enabled && "text-attention", !automation.enabled && "text-bad")} role="status">
          {problem}
        </p>
      ) : null}
      {history.length > 0 ? <RunChart history={history} /> : null}
      {waiting ? (
        <p className="automation-pulse-line" role="status">
          <StatusDot tone="ok" />
          {watchingWords(automation, since ?? automation.watchingSince!)} Nothing has set it off yet.
        </p>
      ) : null}
    </section>
  );
}

/** One run: the pull request or what happened, how it went, and when. It opens the thread it worked in; why it failed shows under it. */
function RunRow({ automation, run, live }: { automation: Automation; run: AutomationRun; live: boolean }) {
  const thread = useRpc("threads.get", { id: run.threadId ?? "" }, { enabled: live && Boolean(run.threadId) }).data;
  const glance = runGlance(automation, run, live ? thread?.activity : undefined);
  const what = run.title ?? sentence(triggerWords(automation.trigger).replace(/^When:? /, ""));
  const opens = run.threadId;
  const words = (
    <>
      {run.pull !== null ? <span className="automation-run-pull tabular">#{run.pull}</span> : null}
      <span className="automation-run-title truncate">{what}</span>
    </>
  );
  return (
    <div className="schedule-row automation-run">
      <div className="schedule-row-line">
        {opens ? (
          <button type="button" className="schedule-row-open" onClick={() => openThread(opens)}>
            {words}
          </button>
        ) : (
          <span className="schedule-row-open">{words}</span>
        )}
        <span className="automation-run-result" data-tone={glance.tone}>
          <GlanceMark glance={glance} />
          {glance.words}
        </span>
        <span className="automation-run-when tabular">{relativeTime(run.at)}</span>
        <ArrowUpRight size={15} className={cn("automation-run-go", !opens && "invisible")} aria-hidden="true" />
      </div>
      {run.problem ? <p className="automation-run-note">{run.problem}</p> : null}
    </div>
  );
}

/** Its runs, newest first. Only the newest run working in a thread reads that thread's state: the ones before it there are done. */
export function AutomationRunList({ automation, runs, more, onMore }: { automation: Automation; runs: readonly AutomationRun[]; more: boolean; onMore: () => void }) {
  const seen = new Set<string>();
  return (
    <section aria-labelledby="automation-runs-heading">
      <h2 id="automation-runs-heading" className="automation-heading">
        Runs
      </h2>
      <div className="schedule-tile">
        {runs.map((run) => {
          const live = run.threadId !== null && !seen.has(run.threadId);
          if (run.threadId) seen.add(run.threadId);
          return <RunRow key={run.key} automation={automation} run={run} live={live} />;
        })}
      </div>
      {more ? (
        <TextButton className="automation-add" onClick={onMore}>
          Show more
        </TextButton>
      ) : null}
    </section>
  );
}
