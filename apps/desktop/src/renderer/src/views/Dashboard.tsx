import { threadWaitsOnYou } from "@openorc/client";
import { Fragment } from "react";
import { useNow } from "../components/AccountUsage";
import { NextSection, useWorkSuggestions } from "../components/dashboard/DashboardNext";
import { DotMatrix } from "../components/dashboard/DashboardParts";
import { PullsSection, ServersSection, ThreadsSection, UsageSection, usePullBrief } from "../components/dashboard/DashboardSide";
import { WaitingSection, WorkingSection } from "../components/dashboard/DashboardWork";
import { ScopedTitle } from "../components/ScopedTitle";
import { TopBar } from "../components/TopBar";
import { useRpc } from "../lib/client";
import { briefClauses, clauseJoin, weekActivity, type BriefCounts } from "../lib/dashboard";
import { DASHBOARD_KEPT, dashboardThreads, dashboardWeek } from "../lib/dashboard-reads";
import { focusedProject, useLayout } from "../lib/layout";
import { workCount } from "../lib/project-activity";
import { useSpaceProjects, useSpaceRpc } from "../lib/space-queries";
import { useScrollEdges } from "../lib/use-scroll-edges";
import "./dashboard.css";

/** The dots a column of the week can light. */
const WEEK_ROWS = 7;
/** How often the week is read again while the dashboard is open. It moves by the hour, so not with every thread. */
const WEEK_EVERY_MS = 60_000;

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The state of everything as one sentence: what counts in ink, the rest quieter. */
function Sentence({ counts }: { counts: BriefCounts }) {
  const clauses = briefClauses(counts);
  if (clauses.length === 0)
    return (
      <p className="dash-headline">
        <em>Nothing is running</em>, and nothing is waiting on you.
      </p>
    );
  return (
    <p className="dash-headline">
      {clauses.map((clause, index) => (
        <Fragment key={clause.rest}>
          {clauseJoin(index, clauses.length)}
          <em>{index === 0 ? capital(clause.strong) : clause.strong}</em> {clause.rest}
        </Fragment>
      ))}
      .
    </p>
  );
}

/**
 * The scoped projects' last seven days, a column an hour, under what they add up to. Its read scans a week of the
 * projects' work, so it starts once `listed` says the lists a person reads first have theirs.
 */
function WeekStrip({ projectId, listed }: { projectId: string | null; listed: boolean }) {
  const projects = useSpaceProjects();
  const now = useNow();
  const ids = (projects.data ?? []).map((project) => project.id).filter((id) => !projectId || id === projectId);
  const read = useRpc("projects.activityAcross", dashboardWeek(ids, now), { ...DASHBOARD_KEPT, enabled: listed && ids.length > 0, refetchInterval: WEEK_EVERY_MS });
  const week = weekActivity(read.data, WEEK_ROWS);
  const settled = Boolean(projects.data) && (ids.length === 0 || !read.isPending);
  const caption = week.turns + week.steps > 0 ? `${workCount(week.turns, week.steps)} in the last 7 days` : "No turns in the last 7 days";
  return (
    <div className="dash-week">
      <p className="dash-caption">{settled ? caption : null}</p>
      <DotMatrix levels={week.levels} rows={WEEK_ROWS} label="Work by hour over the last 7 days" />
    </div>
  );
}

/**
 * Where everything stands, for the selected project or all of them: one sentence, the week's work in dots, then the
 * work itself (the threads that wait on the person, the ones at work, the pull requests to know about and what is
 * worth starting next) beside what runs on this computer and what is left of the week's usage. A list with nothing in
 * it is not drawn.
 */
export function Dashboard() {
  const projectId = useLayout(focusedProject);
  const threads = useSpaceRpc("threads.list", dashboardThreads(projectId), { ...DASHBOARD_KEPT, refetchInterval: 60_000 });
  const pulls = usePullBrief(projectId);
  const suggestions = useWorkSuggestions(projectId);
  const edges = useScrollEdges();
  const waiting = (threads.data ?? []).filter(threadWaitsOnYou);
  const working = (threads.data ?? []).filter((thread) => thread.activity === "running");
  const counts = { working: working.length, waiting: waiting.length, ready: pulls.ready, review: pulls.review };
  const quiet = waiting.length + working.length + pulls.listed.length + suggestions.length === 0 && !pulls.failure;
  return (
    <>
      <TopBar>
        <ScopedTitle>Dashboard</ScopedTitle>
      </TopBar>
      <div {...edges} className="page-column dash-page scroll-edges">
        <div className="dash-brief">
          {threads.data ? <Sentence counts={counts} /> : <p className="dash-headline" />}
          <WeekStrip projectId={projectId} listed={threads.isFetched} />
          <div className="dash-columns" data-quiet={quiet || undefined}>
            {quiet ? null : (
              <div className="dash-stack">
                <WaitingSection projectId={projectId} threads={waiting} />
                <WorkingSection projectId={projectId} threads={working} />
                <PullsSection projectId={projectId} listed={pulls.listed} open={pulls.open} failure={pulls.failure} />
                <NextSection projectId={projectId} suggestions={suggestions} />
              </div>
            )}
            <div className="dash-stack">
              <ServersSection projectId={projectId} />
              <ThreadsSection projectId={projectId} />
              <UsageSection />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
