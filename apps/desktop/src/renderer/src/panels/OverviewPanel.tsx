import { canStopCommands, pageHost, relativeTime, shortPath } from "@openorc/client";
import { harnessName, placeOf, type Project, type ThreadOutput, type ThreadServer, type ThreadSummary } from "@openorc/protocol";
import { useState } from "react";
import { isImagePath } from "../../../shared/image-paths";
import { FileText, Globe, Image, Square, Terminal } from "../components/icons";
import { PanelBar, PanelNotice } from "../components/PanelBar";
import { panelDirectory, panelScope, type PanelContext } from "../components/panel-tools";
import { ThreadLink, ThreadMedia } from "../components/ThreadImages";
import { useBranchPlace } from "../components/ThreadPlaceItems";
import { Button, IconButton } from "../components/ui";
import { useNamedCommands } from "../components/useThreadControls";
import { useRpc, useRpcMutation } from "../lib/client";
import { cn } from "../lib/cn";
import { formatBytes } from "../lib/file-imports";
import { currentPage, usePanelSessions } from "../lib/panel-tabs";
import { revealLabel, ThisComputer } from "../lib/this-computer";
import { useThreadAccounts } from "../lib/use-thread-accounts";
import { OverviewChanges, useLatestFailure, usePullRequestMoves, useThreadPull } from "./overview/OverviewChanges";
import { OverviewFact, OverviewRow, OverviewSection, RowEnd, RowLead, overviewRow } from "./overview/OverviewParts";
import { MOVE_LABELS, elapsed } from "./overview/overview-words";

type ThreadContext = Extract<PanelContext, { kind: "thread" }>;

/**
 * A thread's facts on one page: where it works, what it changed and how its pull request stands, the files it made,
 * and what it left running. Each group shows only while it has something to say; the bar's pill is the pull request's
 * next move.
 */
export function OverviewPanel({ context }: { context: ThreadContext }) {
  const { thread, project } = context;
  const here = !placeOf(thread).elsewhere;
  const directory = panelDirectory(context);
  const pull = useThreadPull(thread).data;
  const { failure, attempt } = useLatestFailure();
  const moves = usePullRequestMoves(thread, pull, attempt);
  const stopServer = useRpcMutation("threads.stopServer");
  const stopCommand = useRpcMutation("threads.stopCommand");
  const [lead] = moves.moves;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelBar title="Overview">
        {lead ? (
          <Button variant="primary" disabled={moves.pending || Boolean(moves.held(lead))} data-tip={moves.held(lead)} onClick={() => moves.run(lead)}>
            {MOVE_LABELS[lead]}
          </Button>
        ) : null}
      </PanelBar>
      {failure ? (
        <PanelNotice tone="bad" role="alert">
          {failure}
        </PanelNotice>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto px-2 pt-1 pb-5">
        <Environment thread={thread} project={project} folder={here ? directory : null} />
        <OverviewChanges thread={thread} project={project} pull={pull} moves={moves} />
        {here ? <Outputs thread={thread} directory={directory} /> : null}
        {here ? <Servers thread={thread} scope={panelScope(context)} pending={stopServer.isPending} onStop={(pid) => attempt(stopServer.mutate, { id: thread.id, pid })} /> : null}
        <BackgroundTasks thread={thread} pending={stopCommand.isPending} onStop={(commandId) => attempt(stopCommand.mutate, { id: thread.id, commandId })} />
      </div>
    </div>
  );
}

/** Where the thread works: the computer, its folder there, its branch and what that started from, and the account its agent runs on. */
function Environment({ thread, project, folder }: { thread: ThreadSummary; project: Project; folder: string | null }) {
  const { place } = useBranchPlace(thread);
  const accounts = useThreadAccounts(thread, project);
  const account = accounts?.accounts.find((entry) => entry.id === accounts.current)?.name;
  const from = thread.workspaceMode === "worktree" && thread.baseBranch ? `from ${thread.baseBranch}` : undefined;
  return (
    <OverviewSection label="Environment">
      <OverviewFact label="Runs on" value={placeOf(thread).mark ?? ThisComputer} />
      {folder ? <OverviewFact label="Folder" value={shortPath(folder)} tip={revealLabel()} onClick={() => window.openorc.revealFile(folder)} /> : null}
      {place.kind === "branch" ? <OverviewFact label="Branch" value={place.label} detail={from} /> : null}
      {account ? <OverviewFact label="Account" value={account} detail={harnessName(thread.agent)} /> : null}
    </OverviewSection>
  );
}

/** Outputs listed before the rest is asked for. */
const LISTED = 6;
const SEPARATOR = /[\\/]/;
/** A path as a link names it, so a colon or a percent sign in a file's name stays part of the name. */
const asLink = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The documents and media the thread's agent made, newest first, each opening as it does from the conversation. */
function Outputs({ thread, directory }: { thread: ThreadSummary; directory: string }) {
  const outputs = useRpc("threads.outputs", { id: thread.id }, { refetchInterval: 15_000 }).data ?? [];
  const [all, setAll] = useState(false);
  if (outputs.length === 0) return null;
  const listed = all ? outputs : outputs.slice(0, LISTED);
  return (
    <ThreadMedia basePath={directory} scopeKey={thread.id} fileScope={{ kind: "thread", id: thread.id }}>
      <OverviewSection label="Outputs">
        {listed.map((output) => (
          <OutputRow key={output.path} output={output} directory={directory} />
        ))}
        {outputs.length > listed.length ? (
          <button type="button" className={cn(overviewRow, "text-ink-3 hover:text-ink")} onClick={() => setAll(true)}>
            Show {outputs.length - listed.length} more
          </button>
        ) : null}
      </OverviewSection>
    </ThreadMedia>
  );
}

function OutputRow({ output, directory }: { output: ThreadOutput; directory: string }) {
  const parts = output.path.split(SEPARATOR);
  const name = parts.pop() ?? output.path;
  const folder = shortPath(parts.join("/"), directory);
  const Icon = isImagePath(output.path) ? Image : FileText;
  return (
    <ThreadLink href={asLink(output.path)} className={cn(overviewRow, "no-underline")}>
      <RowLead>
        <Icon size={16} />
      </RowLead>
      <span className="min-w-0 truncate">{name}</span>
      <span className="min-w-0 flex-1 truncate text-ink-3">{folder === "." ? null : folder}</span>
      <RowEnd>{relativeTime(output.createdAt)}</RowEnd>
    </ThreadLink>
  );
}

/** Shows a server's page in the panel: the tab already on it, else a new one. */
function openServer(scope: string, port: number): void {
  const host = `localhost:${port}`;
  const sessions = usePanelSessions.getState();
  const showing = sessions.sessions[scope]?.tabs.find((tab) => {
    const page = currentPage(tab);
    return page.kind === "browser" && pageHost(page.url) === host;
  });
  if (showing) sessions.select(scope, showing.id);
  else sessions.open(scope, { kind: "browser", url: `http://${host}`, title: "" }, `${scope}:tab:${crypto.randomUUID()}`);
}

/** What listens on a port from the thread's folder, such as a dev server: its port, what serves it, how long and how much memory. */
function Servers({ thread, scope, pending, onStop }: { thread: ThreadSummary; scope: string; pending: boolean; onStop: (pid: number) => void }) {
  const servers = useRpc("threads.servers", { id: thread.id }, { refetchInterval: 5000 }).data ?? [];
  if (servers.length === 0) return null;
  return (
    <OverviewSection label="Servers">
      {servers.map((server) => (
        <ServerRow key={`${server.pid}:${server.port}`} server={server} pending={pending} onOpen={() => openServer(scope, server.port)} onStop={() => onStop(server.pid)} />
      ))}
    </OverviewSection>
  );
}

function ServerRow({ server, pending, onOpen, onStop }: { server: ThreadServer; pending: boolean; onOpen: () => void; onStop: () => void }) {
  return (
    <OverviewRow>
      <span className="w-11 shrink-0 font-mono text-xs tabular">{server.port}</span>
      <span className="min-w-0 truncate" data-tip={server.command}>
        {server.name}
      </span>
      <span className="min-w-0 flex-1 truncate text-ink-3 tabular">
        {elapsed(server.startedAt)} · {formatBytes(server.memoryBytes)}
      </span>
      <IconButton size="sm" aria-label={`Open localhost:${server.port}`} data-tip="Open" onClick={onOpen}>
        <Globe size={15} />
      </IconButton>
      <IconButton size="sm" aria-label={`Stop ${server.name} on port ${server.port}`} data-tip="Stop" disabled={pending} onClick={onStop}>
        <Square size={13} />
      </IconButton>
    </OverviewRow>
  );
}

/** Commands the agent left running, which outlive its turns, each with its own stop. */
function BackgroundTasks({ thread, pending, onStop }: { thread: ThreadSummary; pending: boolean; onStop: (commandId: string) => void }) {
  const commands = useNamedCommands(thread);
  if (commands.length === 0) return null;
  const held = pending || canStopCommands(thread) === false;
  return (
    <OverviewSection label="Background tasks">
      {commands.map((command) => (
        <OverviewRow key={command.id}>
          <RowLead>
            <Terminal size={16} />
          </RowLead>
          <span className="min-w-0 flex-1 truncate font-mono text-xs" data-tip={command.description}>
            {command.description}
          </span>
          <IconButton size="sm" aria-label={`Stop ${command.description}`} data-tip="Stop" disabled={held} onClick={() => onStop(command.id)}>
            <Square size={13} />
          </IconButton>
        </OverviewRow>
      ))}
    </OverviewSection>
  );
}
