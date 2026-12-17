import { useComposerChanges } from "../lib/composer-changes";
import { useHostedComposerChanges } from "../lib/hosted-composer-changes";
import { useProjectGit } from "../lib/project-git";
import {
  CONTINUE_PROMPT,
  conversationAccountRemoved,
  conversationActivity,
  composerPlaceholder,
  heardTranscript,
  askContinues,
  asksBlocked,
  waitingAsks,
  threadActivity,
  conversationSendDisabledReason,
  conversationSteerReason,
  processFit,
  RESTART_PROMPT,
  startSendBlock,
  useThreadStart,
  type SubmitRequest,
} from "@openorc/client";
import {
  WORKSPACE_ID,
  executionMode,
  forkUnavailable,
  harnessShortName,
  isSubagentThread,
  placeOf,
  type AgentKind,
  type FileScope,
  type Project,
  type Run,
  type Task,
  type ThreadSummary,
  type WorkspaceMode,
  type HostedFileScope,
} from "@openorc/protocol";
import { useCallback, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { useConversationSettings, useConversationTranscript, useRpc, useRpcMutation, useSubmit } from "../lib/client";
import { useConversationClaudeAccounts, useThreadAccounts } from "../lib/use-thread-accounts";
import { useThreadMutationPending } from "../lib/thread-mutations";
import { MessageMarks, useMessageMarks } from "./MarkedText";
import { useConversationDraft } from "../lib/conversation-draft";
import { conversationDraftKey } from "../lib/drafts";
import {
  conversationEmptyHint,
  conversationEmptyTitle,
  conversationLocation,
  conversationWorkspaceMode,
  linkFolder,
  toolPathBase,
  workspaceDestination,
} from "../lib/conversation-status-presentation";
import { openThread, useRouter, type MessageTarget } from "../lib/router";
import { useConnectorMentions } from "../lib/connector-mentions";
import { OWN_SKILLS_SCOPE, useSkillCommands } from "../lib/skill-commands";
import { useHostedCapabilities, useHostedSkills } from "../hooks/useHostedCapabilities";
import { ConversationVoice, useRunVoices } from "../lib/turn-authors";
import { ThreadVoicesContext, useThreadVoices } from "../lib/thread-authors";
import { ThreadNotesContext, useComposerNotes, useMentionReveal, useThreadNotes, type ThreadNotesValue } from "./ThreadNotes";
import { VoicesFailed } from "./ThreadVoice";
import { useTurnFooters } from "../lib/turn-footers";
import { AnswersBlocked, AsksDocked } from "./ask-answer";
import { useHostedComposer } from "./HostedSendNotice";
import { HostedConversationBoundary } from "./HostedConversationBoundary";
import { RewindAtTop, RewindProvider, topRewind } from "./Rewind";
import { Composer, type ComposerHandle, type SlashCommand } from "./Composer";
import { QuotableMessages } from "./QuotableMessages";
import { ComposerChoice } from "./ComposerChoice";
import { GitBranch, Laptop } from "./icons";
import { SessionRecovery } from "./SessionRecovery";
import { SkillsLeftOut } from "./SkillsLeftOut";
import { SubagentConversation } from "./SubagentConversation";
import { Transcript } from "./Transcript";
import { TurnChangesProvider, useTurnFooter } from "./TurnFooter";
import { Button, Empty } from "./ui";
import { useOrclingConversation } from "./useOrclingConversation";
import { useOptimisticSend } from "./useOptimisticSend";
import { useThreadControls } from "./useThreadControls";
import { ConversationDraftBoundary } from "./ConversationDraftBoundary";
import { useTaskComposerDraft } from "../lib/task-composer-draft";
import { forgetHostedIntent, withHostedIntent } from "../lib/hosted-send-intent";
import { OutboxKey, starts } from "../lib/outbox";

export type ConversationScope = { kind: "task"; task: Task } | { kind: "thread"; thread: ThreadSummary };

/**
 * The chat over a task's or a thread's runs, shown as one continuous
 * transcript. The composer continues the live session when there is one,
 * queues while the agent is busy, and otherwise starts a run that resumes
 * the agent's last session. Thread drafts survive leaving the screen.
 */
type ConversationProps = { scope: ConversationScope; project: Project; toolbarTarget?: HTMLElement | null };

export function Conversation({ scope, project }: ConversationProps) {
  if (scope.kind === "thread" && scope.thread.owner?.brain === "hosted" && !isSubagentThread(scope.thread))
    return (
      <HostedConversationBoundary thread={scope.thread}>
        <ConversationDraftBoundary thread={scope.thread}>
          {({ draftKey, scope: files }) => <IndividualConversation key={draftKey} scope={scope} project={project} draftKey={draftKey} hostedFiles={files} />}
        </ConversationDraftBoundary>
      </HostedConversationBoundary>
    );
  const content =
    scope.kind === "thread" && isSubagentThread(scope.thread) ? (
      <SubagentConversation thread={scope.thread} project={project} />
    ) : (
      <IndividualConversation key={scope.kind === "thread" ? scope.thread.id : scope.task.id} scope={scope} project={project} />
    );
  return scope.kind === "thread" && scope.thread.owner?.brain === "hosted" ? <HostedConversationBoundary thread={scope.thread}>{content}</HostedConversationBoundary> : content;
}

/** A conversation that ran with one agent, now set to another: that agent starts fresh, from a brief. */
function SwitchingNote({ agent }: { agent: string | null }) {
  if (!agent) return null;
  return <div className="text-xs text-ink-3 px-1">Switching to {harnessShortName(agent)} starts a fresh session. It gets a brief of this conversation, not the other agent's session.</div>;
}

/**
 * The checkout a conversation works in, read only where the project folder has git: the branch a local checkout
 * publishes, which the agent may switch mid-conversation, and its uncommitted changes. `commits` is set where the
 * thread has commits to open, a project with git or the cloud, so a commit's id in a reply opens the commit.
 */
function useCheckout(thread: ThreadSummary | null, project: Project) {
  const hosted = thread?.owner?.brain === "hosted";
  const git = useProjectGit(hosted ? null : project.id);
  const threadId = thread?.id;
  const commits = useMemo(() => (threadId && (hosted || git.tracks) ? { threadId, hosted } : undefined), [threadId, hosted, git.tracks]);
  const checkout = useRpc(
    "git.threadPushState",
    { threadId: thread?.id ?? "" },
    { enabled: Boolean(thread) && thread?.owner?.brain !== "hosted" && git.tracks && thread?.workspaceMode === "current", refetchInterval: 8000 },
  );
  const localChanges = useComposerChanges(thread && thread.owner?.brain !== "hosted" && git.tracks ? { kind: "thread", id: thread.id, projectName: project.name, thread } : null);
  const hostedChanges = useHostedComposerChanges(thread?.owner?.brain === "hosted" ? thread : null, project.name);
  return { checkout, changes: hostedChanges ?? localChanges, git, commits };
}

/** The message the route opened this conversation at, such as a search result; only the focused conversation has one. */
function useMessageTarget(scope: ConversationScope): MessageTarget | undefined {
  return useRouter(({ route }) => {
    if (route.view === "thread" && scope.kind === "thread" && route.threadId === scope.thread.id) return route.message;
    if (route.view === "task" && scope.kind === "task" && route.taskId === scope.task.id) return route.message;
    return undefined;
  });
}

/**
 * Compact, where the thread's place runs it: always on this Mac, and in a cloud thread once its server serves it; until
 * then the composer shows /compact and Compact context held with the reason.
 */
function useCompact(thread: ThreadSummary | null) {
  const mutation = useRpcMutation("threads.compact");
  const held = useHostedCapabilities(thread).reason("compact") !== null;
  const id = thread?.id;
  return { pending: mutation.isPending, error: mutation.error, run: held || !id ? undefined : () => mutation.mutate({ id }) };
}

/**
 * Fork, where the thread's place runs it: on this Mac, and in a cloud thread once its server serves forks. While the
 * thread works, or a message sent from here may be starting its turn, only an agent that can fork mid-turn forks.
 */
function useFork(thread: ThreadSummary | null, working: boolean, fork: () => void): (() => void) | undefined {
  const held = useHostedCapabilities(thread).reason("fork") !== null;
  const mutating = useThreadMutationPending(thread?.id ?? "");
  if (!thread || forkUnavailable(thread.agent, working || mutating) || held) return undefined;
  return thread.owner?.brain === "hosted" || !placeOf(thread).elsewhere ? fork : undefined;
}

/** Forks the thread and opens the fork, unless the fork was refused. */
function useForkThread(threadId: string | undefined) {
  const fork = useRpcMutation("threads.fork");
  const forkThread = fork.mutate;
  const run = useCallback(() => {
    if (threadId) forkThread({ id: threadId }, { onSuccess: (t) => void (!("rejected" in t) && openThread(t.id)) });
  }, [threadId, forkThread]);
  return { run, error: fork.error };
}

/**
 * The skills the composer offers as commands. A cloud thread's turns get the person's own skills from this Mac where
 * its server serves them, and no project's from here. Claude's skills are read as the conversation's account, so not
 * before that account is known, nor once it was removed.
 */
function useConversationSkills({
  conversation,
  thread,
  agent,
  hosted,
  claudeAccounts,
}: {
  conversation: FileScope;
  thread: ThreadSummary | null;
  agent: AgentKind | undefined;
  hosted: boolean;
  claudeAccounts: ReturnType<typeof useConversationClaudeAccounts>;
}) {
  const ownSkillsScope = useHostedSkills(thread) ? OWN_SKILLS_SCOPE : null;
  const accountless = agent === "claude" && (!claudeAccounts || conversationAccountRemoved(thread, claudeAccounts.listed));
  const skillsAsked: Parameters<typeof useSkillCommands> = hosted ? [ownSkillsScope, agent, undefined, { only: "user" }] : [conversation, accountless ? null : agent];
  return useSkillCommands(...skillsAsked);
}

/** A thread's own `/` commands; compacting waits for the turn to finish. */
function threadCommands({ thread, working, compact, fork }: { thread: ThreadSummary | null; working: boolean; compact: (() => void) | undefined; fork: (() => void) | undefined }): SlashCommand[] {
  if (!thread) return [];
  return [
    ...(!working && compact ? [{ name: "compact", hint: "Fold the conversation so far into a summary", run: compact }] : []),
    ...(fork ? [{ name: "fork", hint: "Continue in a new thread from here", run: fork }] : []),
  ];
}

/**
 * What the composer's dock is given: the asks that wait, whose answer they wait on in words, why they can't be answered
 * from here, and which answers continue on the reader's own sign-in and hours.
 */
function dockedAsks(heard: Parameters<typeof waitingAsks>[0], thread: ThreadSummary | null, blocked: string | null) {
  return {
    asks: waitingAsks(heard),
    asksLabel: threadActivity({ activity: "waiting", owner: thread?.owner })?.text,
    asksBlocked: blocked,
    askContinues: (approvalId: string) => askContinues(thread, approvalId),
  };
}

/** A conversation with nothing to show. One rewound to its first message shows nothing else, and keeps its Undo here. */
function EmptyConversation({ thread, composer, title, hint }: { thread: ThreadSummary | null; composer: RefObject<ComposerHandle | null>; title: string; hint: string }) {
  const rewoundToStart = Boolean(topRewind(thread?.rewinds));
  return (
    <RewindProvider thread={rewoundToStart ? thread : null} composer={composer}>
      <Empty title={title} action={rewoundToStart ? <RewindAtTop /> : undefined}>
        {hint}
      </Empty>
    </RewindProvider>
  );
}

/**
 * What a conversation's transcript reads from around it: whose voice each turn is, the marks its messages are drawn
 * with, its turns' change footers, and in a cloud thread others are in, who sent each turn and wrote each message.
 */
function TranscriptContext({
  voice,
  marks,
  footers,
  answersBlocked = null,
  together = null,
  notes,
  thread,
  composer,
  children,
}: {
  /** The conversation, which rewind works in too, and the composer a rewound message goes back to. */
  thread: ThreadSummary | null;
  composer: RefObject<ComposerHandle | null>;
  answersBlocked?: string | null;
  notes?: ThreadNotesValue | undefined;
  together?: ComponentProps<typeof ThreadVoicesContext.Provider>["value"];
  voice: ComponentProps<typeof ConversationVoice.Provider>["value"];
  marks: ComponentProps<typeof MessageMarks.Provider>["value"];
  footers: ComponentProps<typeof TurnChangesProvider>["footers"];
  children: ReactNode;
}) {
  return (
    <ConversationVoice.Provider value={voice}>
      <MessageMarks.Provider value={marks}>
        <TurnChangesProvider footers={footers} threadId={thread?.id}>
          <AnswersBlocked.Provider value={answersBlocked}>
            <ThreadVoicesContext.Provider value={together}>
              <AsksDocked.Provider value>
                <RewindProvider thread={thread} composer={composer}>
                  {notes ? <ThreadNotesContext.Provider value={notes}>{children}</ThreadNotesContext.Provider> : children}
                </RewindProvider>
              </AsksDocked.Provider>
            </ThreadVoicesContext.Provider>
          </AnswersBlocked.Provider>
        </TurnChangesProvider>
      </MessageMarks.Provider>
    </ConversationVoice.Provider>
  );
}

/**
 * The conversation's runs, and its thread as the Mac holds it. A thread whose start the Mac refused it holds not at all:
 * nothing of it is read or saved there, and `startBlock` says why its composer sends nothing.
 */
function useConversationRuns(scope: ConversationScope) {
  const startBlock = startSendBlock(useThreadStart(starts, scope.kind === "thread" ? scope.thread.id : ""));
  const held = scope.kind === "thread" && !startBlock ? scope.thread : null;
  const runsQuery = useRpc(scope.kind === "task" ? "runs.listForTask" : "runs.listForThread", scope.kind === "task" ? { taskId: scope.task.id } : { threadId: held?.id ?? "" }, {
    enabled: scope.kind === "task" || Boolean(held),
  });
  return { runsQuery, held, startBlock };
}

function IndividualConversation({ scope, project, draftKey: capturedKey, hostedFiles }: { scope: ConversationScope; project: Project; draftKey?: string; hostedFiles?: HostedFileScope | null }) {
  const { runsQuery, held, startBlock } = useConversationRuns(scope);
  const runs = runsQuery.data ?? [];
  const firstTaskRun = scope.kind === "task" && runs.length === 0;
  const [selectedWorkspace, setWorkspace] = useState<WorkspaceMode | null>(null);
  const workspaceMode = conversationWorkspaceMode({ scope, firstTaskRun, selected: selectedWorkspace });
  const thread = scope.kind === "thread" ? scope.thread : null;
  const conversation = { kind: scope.kind, id: scope.kind === "thread" ? scope.thread.id : scope.task.id };
  const { checkout, changes: composerChanges, git, commits } = useCheckout(held, project);

  const activeRun: Run | undefined = runs[runs.length - 1];
  const links = linkFolder(scope, project);
  const target = useMessageTarget(scope);
  const hosted = thread?.owner?.brain === "hosted";
  const { merged, transcripts, liveTranscript, hasOlder, loadOlder } = useConversationTranscript({ runs, threadId: thread?.id ?? null, forkedAtRunId: thread?.forkedAtRunId, target, hosted });
  const footers = useTurnFooters({ threadId: thread?.id ?? null, transcripts, blocks: merged?.blocks, basePath: toolPathBase(scope, links ?? project.rootPath), hosted });

  const settings = useConversationSettings({ thread, activeRun });
  const accounts = useThreadAccounts(thread, project, settings.queueClaudeAccount);
  const { choice, mode, permission, permissionReady, permissionError } = settings;
  const orclings = useOrclingConversation({ thread, runs, choice, onModel: settings.selectModel, accounts });
  const voice = useRunVoices(orclings.voice, runs, thread);
  const together = useThreadVoices(thread);
  const draftKey = capturedKey ?? conversationDraftKey(conversation.id);
  const { prompt, setPrompt, clearDraft, error: draftError } = useConversationDraft({ draftKey, threadId: held?.id ?? null, initialText: thread?.draft ?? "" });
  const taskDraft = useTaskComposerDraft({ scope: hostedFiles ?? null, threadId: thread?.id ?? null, draftKey, prompt, setPrompt });
  const submitter = useSubmit();
  const [sends, setSends] = useState(0);
  const compact = useCompact(thread);
  const threadId = thread?.id;
  const fork = useForkThread(threadId);

  const { live, working, generatingImage } = conversationActivity({ thread, activeRun, liveTranscript, compacting: compact.pending });
  const { sameAgent, settingsPending, canSteer } = processFit({ live, activeRun, choice, mode, permission, compacting: compact.pending });
  const steerReason = conversationSteerReason({ canSteer, compacting: compact.pending, settingsPending, sameAgent, agent: activeRun?.agent });
  const composer = useRef<ComposerHandle>(null);
  const cloud = useHostedComposer(thread, { choice, mode, permission }, composer, prompt);
  const claudeAccounts = useConversationClaudeAccounts(choice?.agent === "claude" && !cloud.hosted);
  const sendDisabledReason = conversationSendDisabledReason({
    permissionReady,
    historyLoading: runsQuery.isLoading,
    historyFailed: Boolean(runsQuery.error),
    hasModel: Boolean(choice),
    thread,
    agent: choice?.agent,
    claudeAccounts,
  });
  const turnFooter = useTurnFooter({ footers, threadId, working });
  const switching = Boolean(thread && choice && runs.length > 0 && !runs.some((r) => r.agent === choice.agent));

  const request: Omit<SubmitRequest, "now"> = {
    target: scope.kind === "task" ? { kind: "task", taskId: scope.task.id, ...(firstTaskRun ? { workspaceMode } : {}) } : { kind: "thread", threadId: scope.thread.id },
    working,
    live,
    activeRun,
    agentsUsed: runs.map((r) => r.agent),
    choice,
    mode,
    permission,
    permissionReady,
    compacting: compact.pending,
    waitForSave: settings.waitForSave,
    task: taskDraft.task,
  };
  const optimistic = useOptimisticSend({ submitter, request, run: merged, queued: thread?.queued, prompt, draftKey, hostedFiles, task: taskDraft, route: orclings.route });
  const controls = useThreadControls(thread, { canSteer, reason: steerReason, blocked: cloud.blocked, onSent: () => setSends((count) => count + 1) }, composer, {
    messages: optimistic.queued,
    arriving: optimistic.queueing,
  });
  const submit = async (text: string, attachments: string[], now: boolean) => {
    // A message that asks an Orcling while a turn runs stays in the composer: the Orcling is asked once the turn ends.
    const held = orclings.held(text, working);
    if (held) throw new Error(held);
    const sent = { ...request, now };
    const message = await withHostedIntent(hostedFiles ? draftKey : null, sent, { text, attachments });
    optimistic.send(sent, message);
    setSends((count) => count + 1);
    if ("requestId" in message) forgetHostedIntent(draftKey);
    if (!taskDraft.accepted(text)) clearDraft();
  };
  const restart = () => submitter.submit({ ...request, now: false, restart: true }, { text: RESTART_PROMPT, attachments: [] }).then(clearDraft);
  const continueWith = (claudeAccountId: string) => submitter.submit({ ...request, now: false, claudeAccountId }, { text: CONTINUE_PROMPT, attachments: [] }).then(clearDraft);

  const suggestScope = cloud.hosted ? null : conversation;
  const skills = useConversationSkills({ conversation, thread, agent: choice?.agent, hosted: cloud.hosted, claudeAccounts });
  const connectorMentions = useConnectorMentions(suggestScope, choice?.agent, executionMode(mode, permission));
  const onFork = useFork(thread, working, fork.run);
  const commands: SlashCommand[] = [...threadCommands({ thread, working, compact: compact.run, fork: onFork }), ...skills.commands];
  const marks = useMessageMarks(skills.commands, connectorMentions);

  const location = conversationLocation({ scope, project, mode: workspaceMode, basePath: links ?? project.rootPath, checkoutBranch: checkout.data?.branch, plainFolder: git.state === "none" });
  const emptyHint = conversationEmptyHint({ task: scope.kind === "task", workspace: project.id === WORKSPACE_ID });
  const answersBlocked = asksBlocked(thread);
  const placeholder = composerPlaceholder(choice?.agent, thread);
  const heard = useMemo(() => (optimistic.run ? heardTranscript(optimistic.run, thread) : null), [optimistic.run, thread]);
  const notes = useThreadNotes(thread, heard?.blocks, controls.composer, target?.note ? target.messageId : null);
  const composerNotes = useComposerNotes(thread);
  const mention = useMentionReveal(thread);

  function renderTranscript() {
    if (heard && heard.blocks.length > 0)
      return (
        <TranscriptContext voice={voice} marks={marks} footers={footers} answersBlocked={answersBlocked} together={together.voices} notes={notes} thread={thread} composer={composer}>
          <OutboxKey.Provider value={draftKey}>
            <Transcript
              working={working || optimistic.sending}
              media={{ ...(links ? { basePath: links, fileScope: conversation } : { fileLinks: "cite" }), commits }}
              run={heard}
              scrollKey={conversation.id}
              followKey={sends}
              onFork={onFork}
              hasOlder={hasOlder}
              onLoadOlder={loadOlder}
              reveal={target ?? mention}
              trailing={turnFooter}
            />
          </OutboxKey.Provider>
        </TranscriptContext>
      );
    if (runsQuery.isLoading) return null;
    return orclings.empty ?? <EmptyConversation thread={thread} composer={composer} title={conversationEmptyTitle({ count: runs.length, firstTaskRun })} hint={runs.length === 0 ? emptyHint : ""} />;
  }
  return (
    <div className="conversation-pane h-full min-w-0 flex flex-col min-h-0">
      <QuotableMessages onQuote={(text, note) => composer.current?.quote(text, note)}>{renderTranscript()}</QuotableMessages>
      <div className="composer-padding shrink-0 px-6 pb-6 pt-2">
        <div className="max-w-chat w-full min-w-0 mx-auto grid grid-cols-1 gap-2">
          <ConversationVoice.Provider value={voice}>
            <Composer
              handle={controls.composer}
              draftKey={`${draftKey}.attachments`}
              hostedFiles={hostedFiles}
              value={prompt}
              onChange={setPrompt}
              onSubmit={submit}
              onReady={taskDraft.prepared ? undefined : cloud.onReady}
              notes={composerNotes}
              onInsertTask={taskDraft.insert}
              placeholder={orclings.placeholder ?? placeholder}
              mentions={orclings.mentions}
              modelControl={orclings.modelControl}
              accounts={accounts}
              model={choice}
              onModel={settings.selectModel}
              onExecutionMode={settings.selectExecutionMode}
              mode={mode}
              onMode={settings.selectMode}
              permission={permission}
              onPermission={settings.selectPermission}
              location={location}
              hasStarted={thread?.hasStarted ?? (runs.length > 0 || Boolean(thread?.forkedAtRunId))}
              changes={composerChanges}
              notices={
                <>
                  {controls.queue}
                  {controls.commands}
                  {thread?.session && !working ? (
                    <SessionRecovery
                      thread={thread}
                      disabled={!choice || submitter.pending}
                      onRestart={() => void restart().catch(() => {})}
                      onContinueWith={(id) => void continueWith(id).catch(() => {})}
                    />
                  ) : null}
                  {cloud.notice}
                  <SkillsLeftOut agent={thread?.agent ?? null} on={cloud.hosted} />
                  {together.failed ? <VoicesFailed onRetry={together.retry} /> : null}
                  <SwitchingNote agent={switching && choice ? choice.agent : null} />
                  <ApplyingAutonomous
                    shown={Boolean(settingsPending && activeRun && thread && activeRun.mode === "act" && permission === "autonomous" && activeRun.permissionMode !== permission)}
                    failed={Boolean(settings.error)}
                  />
                </>
              }
              allowEmpty={firstTaskRun}
              disabledReason={taskDraft.blocked ?? startBlock ?? sendDisabledReason ?? orclings.disabledReason ?? cloud.blocked}
              live={live && activeRun ? { runId: activeRun.id, working } : null}
              queueing={Boolean(thread && working)}
              liveByDefault
              steerable={canSteer}
              steerReason={steerReason}
              context={cloud.hosted ? (liveTranscript?.context ?? null) : (thread?.context ?? null)}
              compacting={compact.pending}
              generatingImage={generatingImage}
              onCompact={working ? undefined : compact.run}
              compactDisabledReason={working ? "Available after this turn finishes." : undefined}
              fileSearch={conversation}
              commands={commands}
              onCommandsWanted={skills.onCommandsWanted}
              commandsNotice={skills.commandsNotice}
              {...connectorMentions}
              {...cloud.limits}
              {...dockedAsks(heard, thread, answersBlocked)}
              error={cloud.shown((submitter.error ?? controls.error ?? compact.error ?? fork.error ?? settings.error ?? draftError)?.message ?? permissionError)}
            >
              {firstTaskRun && scope.kind === "task" ? (
                <TaskWorkspaceChoice task={scope.task} project={project} value={workspaceMode} onChange={setWorkspace} busy={optimistic.sending || !runsQuery.data} />
              ) : null}
            </Composer>
          </ConversationVoice.Provider>
          {firstTaskRun ? (
            <TaskDestination destination={workspaceDestination({ mode: workspaceMode, rootPath: project.rootPath, taskPath: scope.kind === "task" ? scope.task.worktreePath : null })} />
          ) : null}
          {runsQuery.error ? <HistoryRetry onRetry={() => void runsQuery.refetch()} /> : null}
        </div>
      </div>
    </div>
  );
}

function TaskWorkspaceChoice({ task, project, value, onChange, busy }: { task: Task; project: Project; value: WorkspaceMode; onChange(value: WorkspaceMode): void; busy: boolean }) {
  return (
    <ComposerChoice
      ariaLabel="Where the task works"
      value={value}
      options={[
        { value: "current" as const, label: "Checkout", hint: project.rootPath, icon: Laptop },
        { value: "worktree" as const, label: "Worktree", hint: task.worktreePath ?? `New isolated worktree from ${task.baseRef ?? project.defaultBranch ?? "HEAD"}`, icon: GitBranch },
      ]}
      onChange={onChange}
      disabled={busy || Boolean(task.worktreePath)}
    />
  );
}

/** Under the composer when the agent's history could not be read: another try. */
function HistoryRetry({ onRetry }: { onRetry: () => void }) {
  return (
    <Button size="sm" variant="ghost" onClick={onRetry}>
      Retry loading agent history
    </Button>
  );
}

/** Autonomous chosen mid-turn, applied to the running turn, or why it could not be. */
function ApplyingAutonomous({ shown, failed }: { shown: boolean; failed: boolean }) {
  if (!shown) return null;
  return (
    <div role="status" className="text-xs text-ink-3 px-1">
      {failed ? "Could not apply Autonomous. Select it again to retry." : "Applying Autonomous to the current turn…"}
    </div>
  );
}

/** Where a task's first run will work, under its composer; whole on demand when the line cuts it off. */
function TaskDestination({ destination }: { destination: string }) {
  return (
    <p className="px-1 text-xs text-ink-3 truncate" data-tip={destination}>
      {destination}
    </p>
  );
}
