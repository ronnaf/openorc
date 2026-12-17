import { useCallback, useEffect, useSyncExternalStore } from "react";
import { titleFromPrompt, type RpcParams, type RpcResults, type ThreadSummary } from "@openorc/protocol";
import type { ModelChoice } from "./model-picker-selection.js";
import { ASK_AGAIN_MS, type Outbox, type Outgoing } from "./outbox.js";

type StartParams = RpcParams<"threads.start">;

/**
 * How this device starts a thread on the Mac, asks after a failed start whether the Mac holds the thread anyway, and
 * drops what its screens read of a thread the Mac refused, so a start sent again reads it afresh.
 */
export interface StartLine {
  launch(params: StartParams): Promise<RpcResults["threads.start"]>;
  /**
   * Whether the Mac holds the thread with its first turn, which is where it records the first message. A thread it made
   * and was cut off before starting, as a quit while it sets a worktree up does, is not held: its words are only here,
   * and a start sent again takes that thread over. A rejection means no answer came: it is asked again.
   */
  started(threadId: string): Promise<boolean>;
  forget(threadId: string): void;
}

/** A thread this device is starting, as it shows until the Mac's own copy takes its place. */
export interface ThreadStart {
  thread: ThreadSummary;
  /** Why the Mac did not take it, or that it never said. Its message shows with Retry and Edit until it goes or goes back to New thread. */
  failed?: string;
}

/** What a start the Mac refused gives back: its thread, its project, and what the composer held. */
export interface TakenBack<D> {
  threadId: string;
  projectId: string;
  draft: D;
}

interface StartInput<D> {
  params: StartParams;
  choice: ModelChoice;
  draft: D;
  line: StartLine;
  /**
   * Puts what a refused start took back into New thread's draft, where it outlasts a quit or reload, and returns how
   * Retry takes it again while New thread holds just what came back.
   */
  giveBack(taken: TakenBack<D>): () => void;
  /** Opens New thread on what Edit gave back. */
  reopen(taken: TakenBack<D>): void;
}

/**
 * Where a device keeps each start on its way, by its thread, until the Mac answers it, so a quit, reload or kill in that
 * time loses none of its words.
 */
export interface StartStore<D> {
  read(): readonly TakenBack<D>[];
  put(start: TakenBack<D>): void;
  remove(threadId: string): void;
  /**
   * Desktop windows share the store: each holds the starts it sends while they are its own, and recovers only those no
   * window holds. An action that does not `wait` does not run while another window holds the start.
   */
  exclusive?(threadId: string, action: () => Promise<void>, wait: boolean): void;
}

/**
 * Where a start stands: on its way; taken by the Mac, leaving once the screens have had a moment to read its copy;
 * refused, its words back in New thread until Retry takes them again; or never answered, its words still saved here.
 */
type Standing = { kind: "sending" } | { kind: "landed" } | { kind: "refused"; retake: () => void } | { kind: "unconfirmed" };

interface Started<D> {
  shown: ThreadStart;
  /** Where the thread's conversation keeps its messages on their way. */
  key: string;
  params: StartParams & { id: string; messageId: string };
  input: StartInput<D>;
  standing: Standing;
}

export interface ThreadStarts<D> {
  /**
   * Shows a new thread and its first message at once, under ids made here that the Mac records them by, and starts it.
   * Retry and Edit on that message are the start's: Retry starts it again, Edit takes it back to New thread. Returns
   * the thread's id.
   */
  start(input: StartInput<D>): string;
  read(threadId: string): ThreadStart | null;
  subscribe(threadId: string, listener: () => void): () => void;
  /** A screen read the Mac's own copy of the thread, its first turn started: whatever the start heard, the Mac took it. */
  held(threadId: string): void;
  /**
   * Settles the starts a quit or reload cut off, as saved: one the Mac holds is done, and the words of one it does not
   * go back to New thread. One the Mac cannot be asked about now waits for the next time.
   */
  recover(started: StartLine["started"], giveBack: (taken: TakenBack<D>) => void): void;
}

/** How long a start the Mac took stays shown from here, while the screens read the Mac's own copy. */
const SETTLE_MS = 2000;
/** How many times a start whose answer was lost is asked after before it shows with Retry and Edit. */
const ASKS = 3;
const UNCONFIRMED = "Couldn’t confirm this thread started.";

const taken = <D>(start: Started<D>): TakenBack<D> => ({ threadId: start.params.id, projectId: start.params.projectId, draft: start.input.draft });

/** The starts shown from here, and the screens that show each. */
function startedHere<D>() {
  const started = new Map<string, Started<D>>();
  const listeners = new Map<string, Set<() => void>>();
  // The starts a screen has shown. One is out of reach once every screen that showed it has closed, not before any has.
  const opened = new Set<string>();
  // How each start this device holds in the store lets go of it, once the start is no longer shown from here.
  const holds = new Map<string, () => void>();
  return {
    get: (threadId: string) => started.get(threadId),
    has: (threadId: string) => started.has(threadId),
    write(threadId: string, next: Started<D> | null) {
      if (next) started.set(threadId, next);
      else {
        started.delete(threadId);
        opened.delete(threadId);
        holds.get(threadId)?.();
        holds.delete(threadId);
      }
      listeners.get(threadId)?.forEach((listener) => listener());
    },
    /** Holds a start in the store for as long as it is shown from here. */
    hold: (threadId: string) => (started.has(threadId) ? new Promise<void>((release) => holds.set(threadId, release)) : Promise.resolve()),
    /** Whether nobody can reach Retry or Edit on a start any more: every screen that showed it has closed. */
    outOfReach: (threadId: string) => opened.has(threadId) && !listeners.has(threadId),
    /** A screen that shows a thread, until it closes; `closed` hears the last one go. */
    watch(threadId: string, listener: () => void, closed: () => void) {
      const group = listeners.get(threadId) ?? new Set();
      group.add(listener);
      listeners.set(threadId, group);
      if (started.has(threadId)) opened.add(threadId);
      return () => {
        group.delete(listener);
        if (group.size) return;
        listeners.delete(threadId);
        closed();
      };
    },
  };
}

/** A start's first message as it waits in the outbox, where Retry and Edit on it are the start's own. */
function firstMessage<D>(sent: Started<D>["params"], draft: D, at: number, own: NonNullable<Outgoing<D>["own"]>): Outgoing<D> {
  return {
    id: sent.messageId,
    text: sent.prompt,
    attachments: sent.attachments ?? [],
    at,
    place: "conversation",
    now: false,
    message: { text: sent.prompt, attachments: sent.attachments ?? [] },
    task: undefined,
    draft,
    own,
  };
}

/** Where a start shown from here stands next: taken by the Mac, refused by it, never answered, or ended. */
function startStandings<D>(outbox: Outbox<D>, store: StartStore<D>, started: ReturnType<typeof startedHere<D>>) {
  const save = (start: Started<D>) => {
    try {
      store.put(taken(start));
    } catch {
      // Storage is full: the start goes on, kept in memory only.
    }
  };
  /** Ends a start shown from here: its message leaves the thread. */
  const drop = (start: Started<D>) => {
    outbox.remove(start.key, start.params.messageId);
    started.write(start.params.id, null);
  };
  const landed = (start: Started<D>) => {
    // Refused, then held after all: New thread gives up what came back.
    if (start.standing.kind === "refused") start.standing.retake();
    store.remove(start.params.id);
    outbox.change(start.key, start.params.messageId, ({ error: _error, failedAt: _failedAt, ...shown }) => ({ ...shown, landedAt: Date.now() }));
    started.write(start.params.id, { ...start, shown: start.shown.failed === undefined ? start.shown : shownAs(start.shown.thread), standing: { kind: "landed" } });
    setTimeout(() => drop(start), SETTLE_MS);
  };
  /** A start the Mac refused. Its words go back into New thread's draft now; its message keeps Retry and Edit while a screen shows it. */
  const refuse = (start: Started<D>, failed: string) => {
    const retake = start.input.giveBack(taken(start));
    store.remove(start.params.id);
    if (started.outOfReach(start.params.id)) return drop(start);
    outbox.change(start.key, start.params.messageId, (shown) => ({ ...shown, error: failed, failedAt: Date.now() }));
    started.write(start.params.id, { ...start, shown: shownAs(start.shown.thread, failed), standing: { kind: "refused", retake } });
  };
  /** A start the Mac was asked after enough. It keeps its words saved, and its message shows Retry and Edit while a screen shows it. */
  const unconfirm = (start: Started<D>) => {
    if (started.outOfReach(start.params.id)) return drop(start);
    outbox.change(start.key, start.params.messageId, (shown) => ({ ...shown, error: UNCONFIRMED, failedAt: Date.now() }));
    started.write(start.params.id, { ...start, shown: shownAs(start.shown.thread, UNCONFIRMED), standing: { kind: "unconfirmed" } });
  };
  return { save, drop, landed, refuse, unconfirm };
}

/** How the starts a quit or reload cut off are settled, as saved. One shown from here is its own start's to settle. */
function savedRecovery<D>(store: StartStore<D>, shownHere: (threadId: string) => boolean): ThreadStarts<D>["recover"] {
  const recovering = new Set<string>();
  return (started, giveBack) => {
    for (const saved of store.read()) {
      const threadId = saved.threadId;
      const settleSaved = async () => {
        if (shownHere(threadId) || recovering.has(threadId) || !store.read().some((each) => each.threadId === threadId)) return;
        recovering.add(threadId);
        try {
          if (!(await started(threadId))) giveBack(saved);
          store.remove(threadId);
        } catch {
          // No answer, or New thread could not take the words: it stays saved for the next time.
        } finally {
          recovering.delete(threadId);
        }
      };
      if (store.exclusive) store.exclusive(threadId, settleSaved, false);
      else void settleSaved();
    }
  };
}

/**
 * The threads this device is starting, kept apart from any screen. The thread opens the moment it is started: its first
 * message waits in the outbox like any message on its way, under the key `keyOf` gives its conversation, and the thread
 * shows from what was sent until the Mac holds it. As with any message, only the Mac says whether a start landed: a
 * failed launch is asked after, and the Mac's own copy read by a screen settles it. One that failed once the Mac held
 * the thread shows there, as the Mac recorded it. Until the Mac answers, `store` keeps the start's words, which
 * `recover` settles after a quit. A start the Mac refuses gives them back to New thread's draft at once, and keeps its
 * message with Retry and Edit while a screen shows the thread: Retry takes the words back again, Edit opens New thread
 * on them. One the Mac never answers shows with Retry and Edit after a few asks.
 */
export function createThreadStarts<D>(outbox: Outbox<D>, newId: () => string, keyOf: (threadId: string) => string, store: StartStore<D>): ThreadStarts<D> {
  const started = startedHere<D>();
  const { save, drop, landed, refuse, unconfirm } = startStandings(outbox, store, started);
  /**
   * A failed launch, settled by the Mac: one it holds was taken, its answer lost or its thread made before something
   * else failed; one it does not was refused. Without an answer it is asked after again, a few times.
   */
  const settle = async (threadId: string, failed: string, asked = 1) => {
    const start = started.get(threadId);
    if (start?.standing.kind !== "sending") return;
    let held: boolean;
    try {
      held = await start.input.line.started(threadId);
    } catch {
      if (started.get(threadId) !== start) return;
      if (asked < ASKS) setTimeout(() => void settle(threadId, failed, asked + 1), ASK_AGAIN_MS);
      else unconfirm(start);
      return;
    }
    // Settled meanwhile, by a screen that read the Mac's copy.
    if (started.get(threadId) !== start) return;
    if (held) landed(start);
    else refuse(start, failed);
  };
  const deliver = async (threadId: string) => {
    const start = started.get(threadId);
    if (!start) return;
    try {
      await start.input.line.launch(start.params);
    } catch (error) {
      return settle(threadId, error instanceof Error ? error.message : "The thread couldn’t start.");
    }
    const now = started.get(threadId);
    if (now && now.standing.kind !== "landed") landed(now);
  };
  const retry = (threadId: string) => {
    const start = started.get(threadId);
    if (start?.standing.kind !== "refused" && start?.standing.kind !== "unconfirmed") return;
    if (start.standing.kind === "refused") {
      start.standing.retake();
      save(start);
    }
    // Sent again now, as the Mac will record it: the turn it starts counts from here.
    outbox.change(start.key, start.params.messageId, ({ error: _error, failedAt: _failedAt, ...shown }) => ({ ...shown, at: Date.now() }));
    started.write(threadId, { ...start, shown: shownAs(start.shown.thread), standing: { kind: "sending" } });
    start.input.line.forget(threadId);
    void deliver(threadId);
  };
  const edit = (threadId: string) => {
    const start = started.get(threadId);
    if (start?.standing.kind !== "refused" && start?.standing.kind !== "unconfirmed") return;
    // Unconfirmed, its words are still only saved here.
    if (start.standing.kind === "unconfirmed") {
      start.input.giveBack(taken(start));
      store.remove(threadId);
    }
    drop(start);
    start.input.reopen(taken(start));
  };
  return {
    start(input) {
      const { params, choice, draft } = input;
      const at = Date.now();
      const sent = { ...params, id: newId(), messageId: `user-${newId()}` };
      const key = keyOf(sent.id);
      const start: Started<D> = { shown: shownAs(startingThread(sent, choice, at)), key, params: sent, input, standing: { kind: "sending" } };
      started.write(sent.id, start);
      save(start);
      store.exclusive?.(sent.id, () => started.hold(sent.id), true);
      outbox.add(key, firstMessage(sent, draft, at, { retry: () => retry(sent.id), edit: () => edit(sent.id) }), () => deliver(sent.id));
      return sent.id;
    },
    read: (threadId) => started.get(threadId)?.shown ?? null,
    subscribe: (threadId, listener) =>
      started.watch(threadId, listener, () => {
        // The last screen showing a failed start closed, and Retry and Edit with it. Its words are back in New thread
        // if refused, else still saved, for `recover`.
        const start = started.get(threadId);
        if (start?.shown.failed) drop(start);
      }),
    held(threadId) {
      const start = started.get(threadId);
      if (start && start.standing.kind !== "landed") landed(start);
    },
    recover: savedRecovery(store, started.has),
  };
}

/**
 * A thread this device is starting, as it changes; null once the Mac holds it, or for any other thread. `held` says the
 * screen read the Mac's own copy of the thread with its first turn started, which settles the start as taken.
 */
export function useThreadStart<D>(starts: ThreadStarts<D>, threadId: string, held = false): ThreadStart | null {
  useEffect(() => {
    if (held) starts.held(threadId);
  }, [starts, threadId, held]);
  const subscribe = useCallback((listener: () => void) => starts.subscribe(threadId, listener), [starts, threadId]);
  return useSyncExternalStore(subscribe, () => starts.read(threadId));
}

/** Why the composer of a thread whose start the Mac refused sends nothing: the Mac holds no thread to take it. */
export function startSendBlock(start: ThreadStart | null): string | null {
  return start?.failed ? "This thread didn’t start. Retry or edit its first message." : null;
}

/**
 * A start as it shows: on its way, its first turn under way, as the Mac holds the thread once started; refused, with
 * nothing running.
 */
function shownAs(thread: ThreadSummary, failed?: string): ThreadStart {
  if (failed === undefined) return { thread: { ...thread, activity: "running" } };
  return { thread: { ...thread, activity: "idle" }, failed };
}

/** A thread as its start describes it, named as the Mac names it. */
function startingThread(params: StartParams & { id: string }, choice: ModelChoice, at: number): ThreadSummary {
  const orcling = params.executionTarget?.kind === "orcling" ? params.executionTarget.orclingId : null;
  return {
    id: params.id,
    projectId: params.projectId,
    title: params.title?.trim() || titleFromPrompt(params.prompt),
    agent: choice.agent,
    model: choice.model,
    effort: choice.effort,
    fastMode: Boolean(choice.fastMode),
    mode: params.mode,
    permissionMode: params.permissionMode,
    workspaceMode: params.workspaceMode ?? "current",
    claudeAccountId: params.claudeAccountId ?? null,
    workingDirectory: params.workingDirectory ?? null,
    orclingId: orcling,
    branch: null,
    worktreePath: null,
    baseSha: null,
    baseBranch: null,
    pinnedAt: null,
    seenAt: at,
    doneAt: null,
    snoozedUntil: null,
    prUrl: null,
    prState: null,
    forkedFromId: null,
    forkedAtRunId: null,
    draft: null,
    importedFrom: null,
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    archivedAt: null,
    hasStarted: true,
    activity: "running",
    unread: false,
    session: { status: "idle", message: null },
    context: null,
    queued: [],
    lastAgentEventAt: null,
    taskCount: 0,
    openTaskCount: 0,
  };
}
