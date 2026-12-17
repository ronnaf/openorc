import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { QueuedMessage } from "@openorc/protocol";
import { messageBody, planSubmit, type OutgoingMessage, type SubmitPlan, type SubmitRequest } from "./conversation-submit.js";
import { workTurns } from "./work-transcript.js";
import { emptyRun, type Block, type RunTranscript } from "./transcript.js";

/**
 * A message on its way from this device. It shows as sent the moment it is sent, under the id the Mac records it with,
 * so the recorded copy takes its place with nothing on screen changing. `D` is what the composer held for it.
 */
export interface Outgoing<D> {
  id: string;
  /** The message as the conversation records it. */
  text: string;
  attachments: string[];
  at: number;
  /** In the conversation, or in the queue over the composer while a turn runs. */
  place: "conversation" | "queue";
  /** As it was sent, for Retry: into the running turn or not, its words and files, the prepared task it carries. */
  now: boolean;
  message: OutgoingMessage;
  task: SubmitRequest["task"];
  /** What the composer held, which Edit gives back to it. */
  draft: D;
  /** Why it did not go. It stays, with Retry, until it goes or is taken back into the composer. */
  error?: string;
  /** When it did not go, which is where it stays in the conversation. */
  failedAt?: number;
  /** When the Mac took it. */
  landedAt?: number;
  /**
   * Retry and Edit of its own, which answer in place of any composer's, as a thread's first message is its start's. Its
   * sender alone can send it again, so it is held here and never saved.
   */
  own?: OutboxActions;
}

/** What Retry and Edit on a message that did not go do, served by the conversation's composer while it is open. */
interface OutboxActions {
  retry(id: string): void;
  edit(id: string): void;
}

export interface Outbox<D> {
  read(key: string): readonly Outgoing<D>[];
  subscribe(key: string, listener: () => void): () => void;
  add(key: string, message: Outgoing<D>, deliver?: () => Promise<void>): void;
  change(key: string, id: string, change: (message: Outgoing<D>) => Outgoing<D>): void;
  /** A send whose answer never came: it stays on its way, saved, for the conversation's watch to ask the Mac about. */
  unanswered(key: string, id: string): void;
  /** Whether a call failed for want of an answer, the Mac out of reach, rather than refused by it. */
  noAnswer(error: unknown): boolean;
  remove(key: string, id: string): void;
  forget(matches: (key: string) => boolean): void;
  recover(key: string, id: string, action: (message: Outgoing<D>) => void | Promise<void>): void;
  watchPending(key: string, accepted: Ask): () => void;
  serve(key: string, actions: OutboxActions): () => void;
  retry(key: string, id: string): void;
  edit(key: string, id: string): void;
}

/** Where an app keeps the messages that did not go, by conversation, so they are still there after it closes. */
export interface OutboxStore<D> {
  read(key: string): readonly Outgoing<D>[];
  put(key: string, message: Outgoing<D>): void;
  remove(key: string, id: string): void;
  subscribe?(key: string, change: () => void): () => void;
  /** Desktop windows share recovery actions as well as storage. Closing a window releases its lock. */
  exclusive?(key: string, id: string, action: () => Promise<void>, wait?: boolean): void;
}

/**
 * Whether the Mac holds a message, by the id it was sent under. Only its answer says a send landed or did not: a call
 * that got no answer is asked again, any other refusal counts as a no; null means this Mac keeps no record to ask.
 */
type Ask = (id: string) => Promise<boolean | null>;

/** How long a question the Mac did not answer waits before it is asked again. */
export const ASK_AGAIN_MS = 3000;

const NOT_RECEIVED = "The message wasn’t received.";
const UNCONFIRMED = "Couldn’t confirm this message arrived.";

const NONE: readonly never[] = [];

function savedRows<D>(store: OutboxStore<D> | undefined, key: string): readonly Outgoing<D>[] {
  return (
    store?.read(key).map((row) => {
      if (row.error !== "Delivery hasn’t been confirmed." || row.failedAt !== undefined) return row;
      const { error: _legacy, ...pending } = row;
      return pending;
    }) ?? NONE
  );
}

/** A conversation's rows once its store changed: those held here that are still this renderer's, then the rest as saved. */
function withSaved<D>(held: readonly Outgoing<D>[], saved: readonly Outgoing<D>[], owned: WeakSet<Outgoing<D>>): readonly Outgoing<D>[] {
  const savedIds = new Set(saved.map((row) => row.id));
  const pending = held.filter((message) => message.own || message.landedAt !== undefined || (savedIds.has(message.id) && owned.has(message)));
  const ids = new Set(pending.map((message) => message.id));
  return [...pending, ...saved.filter((message) => !ids.has(message.id))].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/** Saves a message that did not go. One its store cannot take stays this renderer's, and says its original is still saved. */
function keepFailed<D>(store: OutboxStore<D> | undefined, owned: WeakSet<Outgoing<D>>, key: string, message: Outgoing<D>): Outgoing<D> {
  try {
    store?.put(key, message);
    return message;
  } catch {
    const local = { ...message, error: message.error + " The original message is still saved." };
    owned.add(local);
    return local;
  }
}

/** `noAnswer` tells a call the Mac never answered from one it refused. Without it, every failure is the Mac's answer. */
export function createOutbox<D>(store?: OutboxStore<D>, noAnswer: (error: unknown) => boolean = () => false): Outbox<D> {
  const lists = new Map<string, readonly Outgoing<D>[]>();
  const listeners = new Map<string, Set<() => void>>();
  // These rows belong to this renderer until its send settles or its failed write can be recovered.
  const owned = new WeakSet<Outgoing<D>>();
  const notify = (key: string) => listeners.get(key)?.forEach((listener) => listener());
  // Where a message is saved: nowhere, for one with actions of its own.
  const storeOf = (message: Outgoing<D>) => (message.own ? undefined : store);
  const read = (key: string) => {
    if (!lists.has(key)) lists.set(key, savedRows(store, key));
    return lists.get(key) ?? NONE;
  };
  const refresh = (key: string) => {
    if (!store) return;
    lists.set(key, withSaved(read(key), savedRows(store, key), owned));
    notify(key);
  };
  const remove = (key: string, id: string) => {
    const remaining = read(key).filter((message) => message.id !== id);
    store?.remove(key, id);
    lists.set(key, remaining);
    notify(key);
  };
  return {
    read,
    subscribe(key, listener) {
      const group = listeners.get(key) ?? new Set();
      group.add(listener);
      listeners.set(key, group);
      const stop = store?.subscribe?.(key, () => refresh(key));
      if (stop) refresh(key);
      return () => {
        stop?.();
        group.delete(listener);
        if (!group.size) listeners.delete(key);
      };
    },
    add(key, message, deliver) {
      const previous = read(key);
      const saved = storeOf(message);
      saved?.put(key, message);
      if (deliver) owned.add(message);
      lists.set(key, [...previous.filter((each) => each.id !== message.id), message]);
      if (deliver && saved?.exclusive) saved.exclusive(key, message.id, deliver);
      else if (deliver) void deliver();
      notify(key);
    },
    change(key, id, change) {
      const list = read(key);
      const previous = list.find((each) => each.id === id);
      if (!previous) return;
      let next = change(previous);
      const saved = storeOf(next);
      // Another window may have reconciled this Retry with history while the transport was still pending.
      if (next.error !== undefined && saved && !saved.read(key).some((row) => row.id === id)) {
        remove(key, id);
        return;
      }
      if (next.error !== undefined) next = keepFailed(saved, owned, key, next);
      else if (next.landedAt !== undefined) saved?.remove(key, id);
      else {
        saved?.put(key, next);
        owned.add(next);
      }
      const updated = list.map((each) => (each === previous ? next : each));
      lists.set(key, updated);
      notify(key);
    },
    unanswered(key, id) {
      const row = read(key).find((each) => each.id === id);
      if (!row || !owned.delete(row)) return;
      notify(key);
    },
    noAnswer,
    remove,
    forget(matches) {
      for (const key of [...lists.keys()]) {
        if (!matches(key)) continue;
        lists.delete(key);
        notify(key);
      }
    },
    watchPending(key, accepted) {
      return watchPending(this, store, owned, key, accepted);
    },
    ...composerActions(store, (key, id) => {
      if (store?.subscribe) refresh(key);
      return read(key).find((each) => each.id === id);
    }),
  };
}

function watchPending<D>(outbox: Outbox<D>, store: OutboxStore<D> | undefined, owned: WeakSet<Outgoing<D>>, key: string, accepted: Ask) {
  if (!store) return () => {};
  const checking = new Set<string>();
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = (row: Outgoing<D>) => row.error === undefined && row.landedAt === undefined && !owned.has(row);
  const scan = () => {
    for (const row of outbox.read(key)) {
      if (!pending(row) || checking.has(row.id)) continue;
      checking.add(row.id);
      const stillPending = () => open && savedRows(store, key).some((saved) => saved.id === row.id && pending(saved));
      const check = async () => {
        try {
          if (!stillPending()) return;
          const received = await accepted(row.id).catch((error: unknown) => {
            if (outbox.noAnswer(error)) throw error;
            return false;
          });
          if (!stillPending()) return;
          if (received) outbox.remove(key, row.id);
          else outbox.change(key, row.id, (item) => ({ ...item, place: "conversation", error: received === null ? UNCONFIRMED : NOT_RECEIVED }));
        } catch {
          // An unavailable Mac has not answered the question. Try again while the composer is open.
          if (open) {
            clearTimeout(timer);
            timer = setTimeout(scan, ASK_AGAIN_MS);
          }
        } finally {
          checking.delete(row.id);
        }
      };
      if (store.exclusive) store.exclusive(key, row.id, check, true);
      else void check();
    }
  };
  const stop = outbox.subscribe(key, scan);
  scan();
  return () => {
    open = false;
    clearTimeout(timer);
    stop();
  };
}

/** Recovery is served by the newest mounted composer for the scope. Check ownership again once the window holds the lock. */
function composerActions<D>(store: OutboxStore<D> | undefined, find: (key: string, id: string) => Outgoing<D> | undefined): Pick<Outbox<D>, "recover" | "serve" | "edit" | "retry"> {
  const served = new Map<string, OutboxActions[]>();
  const actions = (key: string, id: string) => find(key, id)?.own ?? served.get(key)?.at(-1);
  return {
    recover(key, id, action) {
      const owner = served.get(key)?.at(-1);
      const take = async () => {
        if (!owner || !served.get(key)?.includes(owner)) return;
        const message = find(key, id);
        if (message?.error !== undefined) await action(message);
      };
      if (store?.exclusive) store.exclusive(key, id, take);
      else void take();
    },
    serve(key, actions) {
      served.set(key, [...(served.get(key) ?? []), actions]);
      return () => {
        const rest = (served.get(key) ?? []).filter((each) => each !== actions);
        if (rest.length) served.set(key, rest);
        else served.delete(key);
      };
    },
    retry: (key, id) => actions(key, id)?.retry(id),
    edit: (key, id) => actions(key, id)?.edit(id),
  };
}

/** A conversation's messages on their way, as they change. */
export function useOutgoing<D>(outbox: Outbox<D>, key: string, recorded?: RunTranscript | null, queued?: readonly QueuedMessage[]): readonly Outgoing<D>[] {
  const subscribe = useCallback((listener: () => void) => outbox.subscribe(key, listener), [outbox, key]);
  const outgoing = useSyncExternalStore(subscribe, () => outbox.read(key));
  useEffect(() => {
    for (const message of outgoing) {
      if (recorded?.blocks.some((block) => block.kind === "message" && block.role === "user" && matchesMessage(block.id, message.id)) || queued?.some((entry) => queuedAs(entry, message.id)))
        outbox.remove(key, message.id);
    }
  }, [outbox, key, recorded, queued, outgoing]);
  return outgoing;
}

/**
 * The conversation as recorded, with this device's messages that are not in it yet: one on its way after everything,
 * one that did not go where it failed, so the turn that runs stays the last. A recorded copy wins.
 */
export function withOutgoing(run: RunTranscript | null, outgoing: readonly Outgoing<unknown>[]): RunTranscript | null {
  const shown = outgoing.filter((message) => message.place === "conversation");
  if (!shown.length) return run;
  const recorded = new Set(run?.blocks.map((block) => block.id));
  const waiting = shown.filter((message) => !recorded.has(message.id) && !recorded.has(`user-${message.id}`));
  if (!waiting.length) return run;
  const base = run ?? emptyRun("pending");
  const blocks = [...base.blocks];
  const turns = waiting.some((message) => message.error !== undefined) ? workTurns(base.blocks) : [];
  function place(message: Outgoing<unknown>) {
    if (message.error === undefined) return blocks.length;
    const next = turns.find((turn, index) => {
      const first = turn.blocks[0];
      // Recorded steers can start a display group within the same provider turn.
      return first && (!first.turnKey || first.turnKey !== turns[index - 1]?.blocks[0]?.turnKey) && (first.at ?? 0) > (message.failedAt ?? message.at);
    });
    return next ? blocks.indexOf(next.blocks[0]!) : blocks.length;
  }
  const placed = waiting
    .map((message) => ({
      before: place(message),
      block: {
        id: message.id,
        kind: "message",
        role: "user",
        text: message.text,
        streaming: false,
        at: message.at,
        pending: true,
        ...(message.error !== undefined && { failed: message.error }),
        ...(message.attachments.length && { attachments: message.attachments }),
      } satisfies Block,
    }))
    .sort((a, b) => a.before - b.before);
  // From the last place to the first, so each place still counts what is recorded before it.
  for (const { before, block } of placed.reverse()) blocks.splice(before, 0, block);
  return { ...base, blocks, blockIndex: new Map(blocks.map((block, index) => [block.id, index])) };
}

/** The queue as the Mac holds it, with this device's messages on their way into it after it, until each is there. */
export function queuedWithOutgoing(queued: QueuedMessage[], outgoing: readonly Outgoing<unknown>[]): QueuedMessage[] {
  const waiting = outgoing.filter((message) => message.place === "queue" && !queued.some((entry) => queuedAs(entry, message.id)));
  if (!waiting.length) return queued;
  return [...queued, ...waiting.map((message) => ({ id: message.id, text: message.text, attachments: message.attachments, queuedAt: message.at }))];
}

// Hosted history prefixes user UUIDs; its queue controls address the raw wire ID.
const matchesMessage = (recorded: string, id: string) => recorded === id || recorded === `user-${id}`;
const queuedAs = (entry: QueuedMessage, id: string) => matchesMessage(entry.requestKey ?? entry.id, id) || entry.id === id;

const onItsWay = (message: Outgoing<unknown>) => message.landedAt === undefined && message.error === undefined;

/** Whether any message here is still on its way into the queue, while the queue's own controls wait for it. */
export const queueing = (outgoing: readonly Outgoing<unknown>[]) => outgoing.some((message) => message.place === "queue" && onItsWay(message));

/** Whether a message is on its way into the conversation, which shows its agent at work from the moment it is sent. */
export const sending = (outgoing: readonly Outgoing<unknown>[]) => outgoing.some((message) => message.place === "conversation" && onItsWay(message));

/** How long a message the Mac took waits for its recorded copy before giving way, as one that went into the queue never shows. */
const SETTLE_MS = 2000;
/** How long a send behind another waits to see that one take hold before planning on what it sees. */
const CATCH_UP_MS = 3000;

type Submitter = {
  /** Whether the Mac holds a message, as `Ask` says. */
  status(request: Omit<SubmitRequest, "now">, id: string): Promise<boolean | null>;
  submit(request: SubmitRequest, message: OutgoingMessage): Promise<SubmitPlan["kind"]>;
};
/** Where a message goes instead of to the conversation's agent, such as to an Orcling it asks by name. */
export type Route = (message: OutgoingMessage) => Promise<void>;

/** Waits for the turn the send before started to show as working: a new run shows first, and still plans as a start. */
function untilCaughtUp(now: () => Omit<SubmitRequest, "now">): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => (now().working || Date.now() - started > CATCH_UP_MS ? resolve() : setTimeout(check, 50));
    check();
  });
}

/** What a composer gives the outbox to send with. */
interface OutboxSends<D> {
  key: string;
  submitter: Submitter;
  request: Omit<SubmitRequest, "now">;
  newId: () => string;
  /** Puts what the composer held back in it, after what is there now, and says why when a send failed. */
  giveBack: (draft: D, failure: string | null) => void;
  /** Where a message goes instead of to the agent, when somewhere else takes it. */
  route?: ((message: OutgoingMessage) => Route | undefined) | undefined;
}

function restoreDraft<D>(outbox: Outbox<D>, key: string, message: Outgoing<D>, failure: string | null, giveBack: OutboxSends<D>["giveBack"]) {
  try {
    giveBack(message.draft, failure);
    outbox.remove(key, message.id);
  } catch (error) {
    outbox.change(key, message.id, (row) => ({ ...row, place: "conversation", error: error instanceof Error ? error.message : "This draft couldn’t be saved." }));
  }
}

/** Retry and Edit on this conversation's messages that did not go, served while its composer is open. */
function useServedActions<D>(outbox: Outbox<D>, key: string, enqueue: (message: Outgoing<D>) => Promise<void>, restore: (message: Outgoing<D>, failure: string | null) => void) {
  useEffect(
    () =>
      outbox.serve(key, {
        retry(id) {
          outbox.recover(key, id, (message) => {
            // Sent again now, as the Mac will record it: the turn it starts counts from here.
            const { error: _error, failedAt: _failedAt, ...failed } = message;
            const again = { ...failed, at: Date.now() };
            outbox.change(key, id, () => again);
            return enqueue(again);
          });
        },
        edit(id) {
          outbox.recover(key, id, (message) => {
            restore(message, null);
          });
        },
      }),
    [outbox, key, enqueue, restore],
  );
}

/**
 * Sends the way a chat does. A message shows as sent the moment it is sent, in the conversation or in the queue while a
 * turn runs, and the composer is free again. Sends go out one at a time, each planned on the conversation as it stands
 * once the one before has taken hold, so two quick messages never start two processes. Whether a send landed is the
 * Mac's to say: a failed call is asked after by its id, since its answer may have been lost on the way back. One the Mac
 * holds landed; one it does not stays where it shows with Retry and Edit, or, refused by the queue, goes back to the
 * composer with the reason. Without an answer it stays on its way under its id, and is asked after until one comes:
 * words go back to the composer, to be sent under a new id, only once the Mac has said it does not hold them.
 */
export function useOutbox<D>(outbox: Outbox<D>, { key, submitter, request, newId, giveBack, route }: OutboxSends<D>) {
  // A queued callback can outlive its screen. Only renders of its original scope update its destination.
  const current = { submitter, request, giveBack, route };
  const scope = useRef<{ key: string; chain: Promise<void>; inFlight: number; landed: boolean; current: typeof current } | null>(null);
  if (scope.current?.key !== key) scope.current = { key, chain: Promise.resolve(), inFlight: 0, landed: false, current };
  const delivery = scope.current;
  delivery.current = current;
  useEffect(() => outbox.watchPending(key, (id) => delivery.current.submitter.status(delivery.current.request, id)), [delivery, key, outbox]);

  const restore = useCallback((message: Outgoing<D>, failure: string | null) => restoreDraft(outbox, key, message, failure, delivery.current.giveBack), [delivery, key, outbox]);
  const deliver = useCallback(
    async (message: Outgoing<D>, behind: boolean) => {
      if (behind && delivery.landed) await untilCaughtUp(() => delivery.current.request);
      if (!outbox.read(key).some((each) => each.id === message.id)) return;
      // Planned on the conversation as it stands now; what it says and the task it carries are its own.
      const { task: _task, ...now } = delivery.current.request;
      const going: SubmitRequest = { ...now, now: message.now, ...(message.task && { task: message.task }) };
      delivery.landed = false;
      const outgoing = { ...message.message, messageId: message.id };
      const landed = (place: Outgoing<D>["place"]) => {
        delivery.landed = true;
        outbox.change(key, message.id, (shown) => ({ ...shown, place, landedAt: Date.now() }));
        setTimeout(() => {
          if (outbox.read(key).find((row) => row.id === message.id)?.landedAt !== undefined) outbox.remove(key, message.id);
        }, SETTLE_MS);
      };
      let routed = false;
      let failure: string;
      try {
        const to = delivery.current.route?.(outgoing);
        routed = Boolean(to);
        const kind = to ? (await to(outgoing), "continue") : await delivery.current.submitter.submit(going, outgoing);
        return landed(kind === "queue" ? "queue" : "conversation");
      } catch (error) {
        failure = error instanceof Error ? error.message : "Message couldn’t send.";
      }
      // A failed call may have landed all the same, its answer lost on the way back: only the Mac can say. Somewhere
      // else a message was routed to keeps no record to ask.
      let held: boolean | null = false;
      if (!routed) {
        try {
          held = await delivery.current.submitter.status(delivery.current.request, message.id);
        } catch (error) {
          // A refusal is the Mac's answer, and settles as a no.
          if (outbox.noAnswer(error)) return outbox.unanswered(key, message.id);
        }
      }
      if (!outbox.read(key).some((each) => each.id === message.id)) return;
      if (held) return landed(message.place);
      if (message.place === "conversation") return outbox.change(key, message.id, (shown) => ({ ...shown, error: failure, failedAt: Date.now() }));
      restore(message, failure);
    },
    [outbox, key, delivery, restore],
  );

  const enqueue = useCallback(
    (message: Outgoing<D>) => {
      const behind = delivery.inFlight > 0;
      delivery.inFlight += 1;
      delivery.chain = delivery.chain
        .then(() => deliver(message, behind))
        .finally(() => {
          delivery.inFlight -= 1;
        });
      return delivery.chain;
    },
    [deliver, delivery],
  );

  /** Shows the message at once and sends it; a send that cannot be planned throws before anything shows. */
  const send = useCallback(
    (sent: SubmitRequest, message: OutgoingMessage, draft: D) => {
      const routed = delivery.current.route?.(message);
      const plan = routed ? null : planSubmit(sent);
      if (plan?.kind === "blocked") throw new Error(plan.reason);
      const queue = plan?.kind === "queue";
      const outgoing: Outgoing<D> = {
        // The id the Mac records it under: a cloud message's own request id or its task's, else a new one.
        id: message.requestId ?? sent.task?.requestId ?? `user-${newId()}`,
        text: messageBody(message.text, message.attachments),
        attachments: message.attachments,
        at: Date.now(),
        place: queue ? "queue" : "conversation",
        now: sent.now,
        message,
        task: sent.task,
        draft,
      };
      outbox.add(key, outgoing, () => enqueue(outgoing));
    },
    [outbox, key, newId, enqueue, delivery],
  );

  useServedActions(outbox, key, enqueue, restore);

  return { send };
}
