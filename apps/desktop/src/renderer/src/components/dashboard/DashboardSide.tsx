import { usageResetLabel } from "@openorc/client";
import { percentLeft, weeklyWindow, type LocalJob, type LocalServer, type LocalThread, type OpenPull } from "@openorc/protocol";
import { useRpc, useRpcMutation } from "../../lib/client";
import { elapsedWords, memoryWords, oncePerRepository, pullReviewWord, pullStanding, pullWantsYou, serversByLoad, type PullStanding } from "../../lib/dashboard";
import { DASHBOARD_KEPT, DASHBOARD_LIVE, dashboardScope } from "../../lib/dashboard-reads";
import { useUsageAccounts } from "../../lib/account-usage-data";
import { openPullRequest, openThread } from "../../lib/router";
import { useInSpace, useSpaceThread } from "../../lib/space-queries";
import { useNow } from "../AccountUsage";
import { HarnessLogo } from "../HarnessLogo";
import { GitMerge, GitPullRequest } from "../icons";
import { Button } from "../ui";
import { Meter, SectionHead, useProjectNames } from "./DashboardParts";

/** The most pull requests the dashboard lists; the rest are a count on the list's name. */
const PULLS_SHOWN = 5;
/** How often the open pull requests are read again while the dashboard is open. */
const PULLS_EVERY_MS = 2 * 60_000;
/** Under this much of a week left, the amount turns amber. */
const LOW_PERCENT = 20;
/** How often what the computer is doing is read again while the dashboard is open. */
const LOAD_EVERY_MS = 10_000;

/**
 * What the scoped projects' servers and threads cost the computer now. Both lists stand on this one read, taken again
 * as the screen opens and as the window comes back to the front.
 */
const useComputerLoad = (projectId: string | null) => useRpc("computer.load", dashboardScope(projectId), { ...DASHBOARD_LIVE, refetchInterval: LOAD_EVERY_MS, refetchOnWindowFocus: true });

/** What a list of servers or threads adds up to: its memory, and its share of the computer's processor. */
function costWords(costs: { memoryBytes: number; cpuPercent: number }[]): string {
  const memory = costs.reduce((sum, cost) => sum + cost.memoryBytes, 0);
  return `${memoryWords(memory)} · ${Math.round(costs.reduce((sum, cost) => sum + cost.cpuPercent, 0))}% CPU`;
}

/** The thread whose worktree a server runs in, by its title, which opens it. Nothing until the thread is known. */
function ServerThread({ id }: { id: string }) {
  const thread = useSpaceThread(id);
  const title = thread.data?.title ?? thread.knownTitle;
  if (!title) return null;
  return (
    <button type="button" className="dash-server-thread focus-ring" onClick={() => openThread(id)}>
      {title}
    </button>
  );
}

/**
 * A server's row: its name, its port, its share of the computer's processor and its memory, over where it runs.
 * `project` is the name of its project, given when the list spans several; a server in a thread's worktree names the
 * thread too.
 */
function ServerRow({ server, project, onStop, stopping }: { server: LocalServer; project: string | null; onStop: () => void; stopping: boolean }) {
  return (
    <div className="dash-server">
      <span className="dash-side-name" data-tip={server.command}>
        {server.name}
      </span>
      <span className="dash-port">{server.port}</span>
      <Meter percent={server.cpuPercent} />
      <span className="dash-server-end">
        <span className="dash-amount tabular">{memoryWords(server.memoryBytes)}</span>
        <Button size="sm" className="dash-server-stop" disabled={stopping} aria-label={`Stop ${server.name} on port ${server.port}`} onClick={onStop}>
          Stop
        </Button>
      </span>
      {project || server.threadId ? (
        <span className="dash-place">
          {project ? <span>{project}</span> : null}
          {server.threadId ? <ServerThread id={server.threadId} /> : null}
        </span>
      ) : null}
    </div>
  );
}

/**
 * What listens on a port from inside the scoped projects' folders, the busiest first: its name, its port, where it
 * runs, how much of the computer's processor it uses as dots, and its memory, both counted with the processes it
 * started. What a thread's agent runs is told with the threads. A row offers Stop in place of its memory while pointed
 * at. Nothing when no server runs.
 */
export function ServersSection({ projectId }: { projectId: string | null }) {
  const inSpace = useInSpace();
  const projectName = useProjectNames(projectId);
  const servers = serversByLoad((useComputerLoad(projectId).data?.servers ?? []).filter((server) => inSpace(server.projectId)));
  const stop = useRpcMutation("servers.stop");
  if (servers.length === 0) return null;
  // A process that listens on two ports is two rows of one cost, counted once.
  const processes = [...new Map(servers.map((server) => [server.pid, server])).values()];
  return (
    <section>
      <SectionHead note={costWords(processes)}>Servers</SectionHead>
      {servers.map((server) => (
        <ServerRow key={`${server.pid}:${server.port}`} server={server} project={projectName(server.projectId)} stopping={stop.isPending} onStop={() => stop.mutate({ pid: server.pid })} />
      ))}
    </section>
  );
}

/** A thread's heavy commands on one line, each with how long it has run: "tsc · 38s, Vitest · 2m". */
const jobWords = (jobs: LocalJob[]) => jobs.map((job) => `${job.name} · ${elapsedWords(job.runningSeconds * 1000)}`).join(", ");

/**
 * A thread's row, which opens the thread: its title, its share of the computer's processor and its memory, over the
 * heavy commands it runs now. `project` is the name of its project, given when the list spans several. Nothing until
 * the thread is known.
 */
function ThreadLoadRow({ load, project }: { load: LocalThread; project: string | null }) {
  const thread = useSpaceThread(load.threadId);
  const title = thread.data?.title ?? thread.knownTitle;
  if (!title) return null;
  return (
    <button type="button" className="dash-thread focus-ring" onClick={() => openThread(load.threadId)}>
      <span className="dash-side-name">{title}</span>
      <Meter percent={load.cpuPercent} />
      <span className="dash-amount tabular">{memoryWords(load.memoryBytes)}</span>
      {project || load.jobs.length > 0 ? (
        <span className="dash-place">
          {project ? <span>{project}</span> : null}
          {load.jobs.length > 0 ? <span>{jobWords(load.jobs)}</span> : null}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The scoped projects' threads whose agents run on this computer now, the one holding the most memory first: each
 * with what its agent and every command the agent runs cost, as a server is told. A server a thread started is told
 * with the servers. Nothing when no agent runs.
 */
export function ThreadsSection({ projectId }: { projectId: string | null }) {
  const inSpace = useInSpace();
  const projectName = useProjectNames(projectId);
  const threads = (useComputerLoad(projectId).data?.threads ?? []).filter((thread) => inSpace(thread.projectId));
  if (threads.length === 0) return null;
  return (
    <section>
      <SectionHead note={costWords(threads)}>Threads</SectionHead>
      {threads.map((thread) => (
        <ThreadLoadRow key={thread.threadId} load={thread} project={projectName(thread.projectId)} />
      ))}
    </section>
  );
}

/** A pull request the dashboard lists: the project it opens in, and where its checks leave it. */
export interface BriefPull {
  projectId: string;
  pull: OpenPull;
  standing: PullStanding;
}

/**
 * The open pull requests of the scoped projects as the dashboard reads them, all in one read: the few it lists, the
 * person's moves first and then the latest changed; how many are open in all; how many are ready to merge or want the
 * person's review; and, when GitHub could not be asked, why. What an earlier read listed stays listed meanwhile.
 */
export function usePullBrief(projectId: string | null) {
  const inSpace = useInSpace();
  const read = useRpc("pulls.open", dashboardScope(projectId), { ...DASHBOARD_KEPT, refetchInterval: PULLS_EVERY_MS });
  const told = oncePerRepository((read.data ?? []).filter((open) => inSpace(open.projectId)));
  const pulls = told.flatMap((open) => open.pulls.map((pull): BriefPull => ({ projectId: open.projectId, pull, standing: pullStanding(pull) })));
  const listed = [...pulls].sort((left, right) => Number(pullWantsYou(right.pull)) - Number(pullWantsYou(left.pull)) || right.pull.updatedAt - left.pull.updatedAt).slice(0, PULLS_SHOWN);
  return {
    listed,
    open: told.reduce((sum, open) => sum + open.total, 0),
    ready: pulls.filter(({ standing }) => standing.ready).length,
    review: pulls.filter(({ pull }) => pull.askedOfYou).length,
    failure: read.error?.message ?? null,
  };
}

/** A row's colour: its checks' when they say something, else amber when the next move is the person's. */
const pullTone = ({ pull, standing }: BriefPull) => standing.tone ?? (pullWantsYou(pull) ? "attention" : undefined);

/**
 * A pull request's row, which opens its page: its title over where its checks leave it, led by its project's name when
 * the list spans several.
 */
function PullRowLine({ entry, project }: { entry: BriefPull; project: string | null }) {
  const { projectId, pull, standing } = entry;
  const Icon = standing.ready ? GitMerge : GitPullRequest;
  return (
    <button type="button" className="dash-pull focus-ring" data-tone={pullTone(entry)} onClick={() => openPullRequest(projectId, pull.number)}>
      <Icon size={17} className="dash-pull-icon" />
      <span className="dash-row-text">
        <span className="dash-row-title">{pull.title}</span>
        <span className="dash-row-line">
          {project ? <span className="dash-project">{project}</span> : null}
          <span className="dash-pull-standing">
            {standing.dots.length > 0 ? (
              <span className="dash-checks" aria-hidden="true">
                {standing.dots.map((dot, index) => (
                  <i key={index} data-check={dot} />
                ))}
              </span>
            ) : null}
            <span className="dash-pull-state">{standing.word ?? pullReviewWord(pull)}</span>
          </span>
        </span>
      </span>
      <span className="dash-port">#{pull.number}</span>
    </button>
  );
}

/**
 * The pull requests to know about, each opening its page and naming its project when the list spans several. A read
 * GitHub did not answer says why in one line, over what was last listed. Nothing when none is open.
 */
export function PullsSection({ projectId, listed, open, failure }: { projectId: string | null; listed: BriefPull[]; open: number; failure: string | null }) {
  const projectName = useProjectNames(projectId);
  if (listed.length === 0 && !failure) return null;
  return (
    <section>
      <SectionHead note={open > listed.length ? `${open} open` : undefined}>Pull requests</SectionHead>
      {failure ? <p className="dash-note">{failure}</p> : null}
      {listed.map((entry) => (
        <PullRowLine key={`${entry.projectId}#${entry.pull.number}`} entry={entry} project={projectName(entry.projectId)} />
      ))}
    </section>
  );
}

/**
 * How much of each account's week is left, as dots and a number, amber when it runs low. When it resets is said on
 * demand. An account that reports no weekly limit is left out, and so is the list when none does.
 */
export function UsageSection() {
  const { accounts } = useUsageAccounts(DASHBOARD_KEPT);
  const now = useNow();
  const weeks = accounts.flatMap((account) => {
    const week = weeklyWindow(account.windows);
    const left = week && percentLeft(week);
    return week && left !== null ? [{ account, left: Math.round(left), resets: week.resetsAt }] : [];
  });
  if (weeks.length === 0) return null;
  return (
    <section>
      <SectionHead>Usage this week</SectionHead>
      {weeks.map(({ account, left, resets }) => (
        <div key={account.id} className="dash-usage" data-tip={resets === null ? undefined : usageResetLabel(resets, now)}>
          <HarnessLogo id={account.provider} size={15} tint={account.tint} />
          <span className="dash-side-name">{account.name}</span>
          <Meter percent={left} />
          <span className="dash-amount tabular" data-low={left < LOW_PERCENT || undefined}>
            {left}% left
          </span>
        </div>
      ))}
    </section>
  );
}
