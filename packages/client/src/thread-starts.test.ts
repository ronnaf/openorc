import type { RpcParams, RpcResults } from "@openorc/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createOutbox, type Outgoing, type OutboxStore } from "./outbox.js";
import { createThreadStarts, type StartLine, type StartStore, type TakenBack } from "./thread-starts.js";

afterEach(() => vi.useRealTimers());

const params: RpcParams<"threads.start"> = { projectId: "p1", agent: "codex", model: "fixture", mode: "act", permissionMode: "autonomous", workspaceMode: "current", prompt: "Fix the flaky test" };
const choice = { agent: "codex" as const, model: "fixture", effort: null, fastMode: false };

/** A Mac whose answers to a start the test gives, which holds a thread only when the test says so, and can be out of reach. */
function mac() {
  const sent: RpcParams<"threads.start">[] = [];
  const answers: { resolve(): void; reject(error: Error): void }[] = [];
  // What the line was asked, in order: each start sent, and each thread whose reads were dropped.
  const asked: string[] = [];
  let holds = false;
  let reachable = true;
  // How many times it was asked whether it holds a thread.
  let asks = 0;
  const line: StartLine = {
    launch: (start) =>
      new Promise<RpcResults["threads.start"]>((resolve, reject) => {
        sent.push(start);
        asked.push(`start ${start.id}`);
        answers.push({ resolve: () => resolve({ thread: { id: start.id } } as RpcResults["threads.start"]), reject });
      }),
    started: async () => {
      asks += 1;
      if (!reachable) throw new Error("Your Mac did not answer in time.");
      return holds;
    },
    forget: (threadId) => void asked.push(`forget ${threadId}`),
  };
  return { line, sent, asked, answer: () => answers.at(-1)!, hold: () => (holds = true), reach: (now: boolean) => (reachable = now), asks: () => asks };
}

/** Where an app keeps a conversation's messages that did not go, which says what it holds and when it changed. */
function shelf() {
  const rows = new Map<string, Outgoing<string>[]>();
  const watching = new Set<() => void>();
  const without = (key: string, id: string) => (rows.get(key) ?? []).filter((each) => each.id !== id);
  const store: OutboxStore<string> = {
    read: (key) => rows.get(key) ?? [],
    put: (key, message) => void rows.set(key, [...without(key, message.id), message]),
    remove: (key, id) => void rows.set(key, without(key, id)),
    subscribe(_key, change) {
      watching.add(change);
      return () => void watching.delete(change);
    },
  };
  return { store, changed: () => watching.forEach((change) => change()) };
}

/**
 * Where an app keeps its starts on their way. Desktop windows share theirs: a start one holds is out of reach of an
 * action that does not wait. A phone's is its own.
 */
function startStore(windows = true) {
  const saved = new Map<string, TakenBack<string>>();
  const locks = new Map<string, Promise<void>>();
  const store: StartStore<string> = {
    read: () => [...saved.values()],
    put: (start) => void saved.set(start.threadId, start),
    remove: (threadId) => void saved.delete(threadId),
    exclusive(threadId, action, wait) {
      const before = locks.get(threadId);
      if (before && !wait) return;
      const run = (before ?? Promise.resolve()).then(action).finally(() => {
        if (locks.get(threadId) === run) locks.delete(threadId);
      });
      locks.set(threadId, run);
    },
  };
  if (!windows) delete store.exclusive;
  return { store, saved };
}

/** The key a device gives a thread's conversation in its outbox. */
const keyOf = (threadId: string) => `conversation.${threadId}`;

/** A start, with the thread's composer open on it as the thread view opens one, serving its other messages. */
// Ids stay unique across setups, as starts that share a store need.
let next = 0;

function setup(store?: OutboxStore<string>, saved = startStore().store) {
  const outbox = createOutbox<string>(store);
  const starts = createThreadStarts(outbox, () => `id-${++next}`, keyOf, saved);
  const line = mac();
  // New thread's draft as giving back leaves it, and how Retry takes the words again.
  const retake = vi.fn();
  const giveBack = vi.fn(() => retake);
  const reopen = vi.fn();
  const id = starts.start({ params, choice, draft: "the composer's words", line: line.line, giveBack, reopen });
  const key = keyOf(id);
  const composer = { retry: vi.fn(), edit: vi.fn() };
  outbox.serve(key, composer);
  const messageId = outbox.read(key)[0]!.id;
  return { outbox, starts, line, id, key, messageId, giveBack, retake, reopen, composer };
}

it("shows the thread and its message at once, under the ids the Mac records them by, until the Mac holds it", async () => {
  vi.useFakeTimers();
  const { outbox, starts, line, id, key } = setup();
  expect(starts.read(id)?.thread, "at work from the start, as the Mac holds it once started").toMatchObject({
    id,
    projectId: "p1",
    title: "Fix the flaky test",
    agent: "codex",
    model: "fixture",
    activity: "running",
  });
  const [message] = outbox.read(key);
  expect(message?.text).toBe("Fix the flaky test");
  expect(message?.landedAt ?? message?.error, "on its way").toBeUndefined();
  expect(line.sent).toEqual([{ ...params, id, messageId: message!.id }]);

  line.answer().resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(outbox.read(key)[0]?.landedAt).toEqual(expect.any(Number));
  await vi.advanceTimersByTimeAsync(2000);
  expect(starts.read(id)).toBeNull();
  expect(outbox.read(key)).toEqual([]);
});

it("keeps a refused start's message with why, and its Retry takes its words from New thread and starts it again under the same ids", async () => {
  const { outbox, starts, line, id, key, messageId, composer, retake } = setup();
  line.answer().reject(new Error("Codex is not signed in."));
  await vi.waitFor(() => expect(starts.read(id)?.failed).toBe("Codex is not signed in."));
  expect(outbox.read(key)[0]).toMatchObject({ error: "Codex is not signed in.", failedAt: expect.any(Number) });
  expect(starts.read(id)?.thread.activity, "nothing runs in a thread the Mac refused").toBe("idle");

  const retriedAt = Date.now() + 60_000;
  vi.spyOn(Date, "now").mockReturnValue(retriedAt);
  outbox.retry(key, messageId);
  vi.restoreAllMocks();
  expect(composer.retry, "the start's, not the composer's").not.toHaveBeenCalled();
  expect(outbox.read(key)[0]?.at, "sent again now, so its turn counts from the retry").toBe(retriedAt);
  expect(starts.read(id)?.failed).toBeUndefined();
  expect(starts.read(id)?.thread.activity).toBe("running");
  expect(outbox.read(key)[0]).not.toHaveProperty("error");
  expect(outbox.read(key)[0]).not.toHaveProperty("failedAt");
  expect(line.asked, "what was read of it while refused is dropped before it goes again").toEqual([`start ${id}`, `forget ${id}`, `start ${id}`]);
  expect(line.sent[1]).toEqual(line.sent[0]);
  expect(retake, "New thread gives up the words it got back").toHaveBeenCalledTimes(1);
});

it("opens New thread on a refused start's words on Edit", async () => {
  const { outbox, starts, line, id, key, messageId, giveBack, reopen, composer } = setup();
  line.answer().reject(new Error("No such project."));
  await vi.waitFor(() => expect(starts.read(id)?.failed).toBeDefined());
  outbox.edit(key, messageId);
  expect(composer.edit).not.toHaveBeenCalled();
  const taken = { threadId: id, projectId: "p1", draft: "the composer's words" };
  expect(giveBack).toHaveBeenCalledExactlyOnceWith(taken);
  expect(reopen).toHaveBeenCalledWith(taken);
  expect(starts.read(id)).toBeNull();
  expect(outbox.read(key)).toEqual([]);
});

it("gives a refused start's words back to New thread at once, so a quit or reload before Retry or Edit loses none of them", async () => {
  const { outbox, starts, line, id, key, messageId, giveBack, reopen } = setup();
  const closeView = starts.subscribe(id, () => undefined);
  const closeTab = starts.subscribe(id, () => undefined);
  line.answer().reject(new Error("Codex is not signed in."));
  await vi.waitFor(() => expect(starts.read(id)?.failed).toBe("Codex is not signed in."));
  expect(giveBack, "in New thread's saved draft before anything else happens").toHaveBeenCalledExactlyOnceWith({ threadId: id, projectId: "p1", draft: "the composer's words" });
  expect(outbox.read(key)[0], "still offering Retry and Edit where it shows").toMatchObject({ id: messageId, error: "Codex is not signed in." });

  closeView();
  expect(starts.read(id)?.failed, "still shown by the other").toBeDefined();
  closeTab();
  expect(giveBack, "given back once").toHaveBeenCalledTimes(1);
  expect(reopen, "New thread is not opened over wherever the person went").not.toHaveBeenCalled();
  expect(starts.read(id)).toBeNull();
  expect(outbox.read(key)).toEqual([]);
});

it("gives back a start the Mac refuses after its screen closed, and keeps one whose screen opened again", async () => {
  const left = setup();
  left.starts.subscribe(left.id, () => undefined)();
  expect(left.giveBack, "on its way: the Mac may still take it").not.toHaveBeenCalled();
  left.line.answer().reject(new Error("No such project."));
  await vi.waitFor(() => expect(left.giveBack).toHaveBeenCalledWith({ threadId: left.id, projectId: "p1", draft: "the composer's words" }));
  expect(left.starts.read(left.id)).toBeNull();
  expect(left.outbox.read(left.key)).toEqual([]);

  const back = setup();
  back.starts.subscribe(back.id, () => undefined)();
  back.starts.subscribe(back.id, () => undefined);
  back.line.answer().reject(new Error("No such project."));
  await vi.waitFor(() => expect(back.starts.read(back.id)?.failed).toBe("No such project."));
  expect(back.outbox.read(back.key)[0]?.error, "Retry and Edit stay while it shows").toBe("No such project.");
});

it("keeps a start whose answer was lost on its way while the Mac cannot be asked, and counts it taken once a screen reads the Mac's copy", async () => {
  vi.useFakeTimers();
  const { outbox, starts, line, id, key, giveBack } = setup();
  const close = starts.subscribe(id, () => undefined);
  line.reach(false);
  line.answer().reject(new Error("The connection to your Mac dropped before it answered."));
  await vi.advanceTimersByTimeAsync(5000);
  expect(starts.read(id)?.failed, "not refused: nobody has said so").toBeUndefined();
  expect(starts.read(id)?.thread.activity).toBe("running");
  expect(outbox.read(key)[0]).not.toHaveProperty("error");

  close();
  expect(giveBack, "its words stay with the start the Mac may hold").not.toHaveBeenCalled();
  starts.held(id);
  expect(outbox.read(key)[0]?.landedAt).toEqual(expect.any(Number));
  await vi.advanceTimersByTimeAsync(2000);
  expect(starts.read(id)).toBeNull();
  expect(outbox.read(key)).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(giveBack).not.toHaveBeenCalled();
  expect(line.sent, "never started twice").toHaveLength(1);
});

it("asks after a start whose answer was lost, and gives its words back once the Mac says it holds none", async () => {
  vi.useFakeTimers();
  const { starts, line, id, giveBack } = setup();
  line.reach(false);
  line.answer().reject(new Error("The connection to your Mac dropped before it answered."));
  await vi.advanceTimersByTimeAsync(5000);
  expect(giveBack).not.toHaveBeenCalled();
  line.reach(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(starts.read(id)?.failed).toBe("The connection to your Mac dropped before it answered.");
  expect(giveBack).toHaveBeenCalledTimes(1);
});

it("stops asking after a start the Mac never answers, and offers Retry and Edit on it with its words still saved", async () => {
  vi.useFakeTimers();
  const { store, saved } = startStore();
  const { outbox, starts, line, id, key, messageId, giveBack, reopen } = setup(undefined, store);
  starts.subscribe(id, () => undefined);
  line.reach(false);
  line.answer().reject(new Error("The connection to your Mac dropped before it answered."));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(line.asks(), "a few times, not for good").toBe(3);
  expect(starts.read(id)?.failed).toBe("Couldn’t confirm this thread started.");
  expect(outbox.read(key)[0]?.error).toBe("Couldn’t confirm this thread started.");
  expect(giveBack, "the Mac may hold it: its words are not back in New thread").not.toHaveBeenCalled();
  expect([...saved.keys()]).toEqual([id]);

  line.reach(true);
  outbox.retry(key, messageId);
  expect(line.sent, "again under the same ids").toEqual([line.sent[0], line.sent[0]]);
  line.answer().reject(new Error("The connection to your Mac dropped before it answered."));
  line.reach(false);
  await vi.advanceTimersByTimeAsync(60_000);
  outbox.edit(key, messageId);
  const taken = { threadId: id, projectId: "p1", draft: "the composer's words" };
  expect(giveBack).toHaveBeenCalledExactlyOnceWith(taken);
  expect(reopen).toHaveBeenCalledWith(taken);
  expect(saved.size).toBe(0);
});

it("saves a start's words until the Mac answers, and after a quit gives them back once the Mac says it holds no such thread", async () => {
  const { store, saved } = startStore(false);
  const landing = setup(undefined, store);
  const refused = setup(undefined, store);
  const cutOff = setup(undefined, store);
  const unanswered = setup(undefined, store);
  expect(saved.size).toBe(4);
  landing.line.answer().resolve();
  refused.line.answer().reject(new Error("No such project."));
  await vi.waitFor(() => expect(saved.size).toBe(2));
  expect(refused.giveBack, "the words are in New thread instead").toHaveBeenCalledTimes(1);

  // The app quits with two starts on their way, and opens again.
  const relaunched = createThreadStarts(createOutbox<string>(), () => "fresh", keyOf, store);
  const giveBack = vi.fn();
  const away = vi.fn(async () => {
    throw new Error("Your Mac did not answer in time.");
  });
  relaunched.recover(away, giveBack);
  await new Promise((settled) => setTimeout(settled, 0));
  expect(away).toHaveBeenCalledTimes(2);
  expect(giveBack).not.toHaveBeenCalled();
  expect(saved.size, "kept while the Mac cannot say").toBe(2);
  relaunched.recover(async (threadId) => threadId === unanswered.id, giveBack);
  await vi.waitFor(() => expect(saved.size).toBe(0));
  expect(giveBack).toHaveBeenCalledExactlyOnceWith({ threadId: cutOff.id, projectId: "p1", draft: "the composer's words" });
});

it("recovers no start another window is still sending, and takes one it let go of", async () => {
  vi.useFakeTimers();
  const { store, saved } = startStore();
  const sending = setup(undefined, store);
  const other = createThreadStarts(createOutbox<string>(), () => "other", keyOf, store);
  const giveBack = vi.fn();
  other.recover(async () => false, giveBack);
  await vi.advanceTimersByTimeAsync(0);
  expect(giveBack, "the window sending it may still hear the Mac take it").not.toHaveBeenCalled();
  expect(saved.size).toBe(1);

  sending.starts.subscribe(sending.id, () => undefined)();
  sending.line.reach(false);
  sending.line.answer().reject(new Error("The connection to your Mac dropped before it answered."));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sending.starts.read(sending.id), "let go of, unanswered").toBeNull();
  other.recover(async () => false, giveBack);
  await vi.advanceTimersByTimeAsync(0);
  expect(giveBack).toHaveBeenCalledExactlyOnceWith({ threadId: sending.id, projectId: "p1", draft: "the composer's words" });
  expect(saved.size).toBe(0);
});

it("counts a start as taken when the Mac holds the thread though its answer said otherwise", async () => {
  const { outbox, starts, line, id, key, messageId, reopen } = setup();
  line.hold();
  line.answer().reject(new Error("The connection dropped."));
  await vi.waitFor(() => expect(outbox.read(key)[0]?.landedAt).toEqual(expect.any(Number)));
  expect(starts.read(id)?.failed).toBeUndefined();
  outbox.edit(key, messageId);
  expect(reopen, "nothing to take back").not.toHaveBeenCalled();
});

it("holds a start's message apart from the app's store, through each read of it, with Retry still the start's", async () => {
  const kept = shelf();
  const { outbox, line, key, messageId } = setup(kept.store);
  // A composer open on the thread asks the Mac after messages some other window left on their way. This one is not one.
  const accepted = vi.fn(async () => false);
  const stop = outbox.watchPending(key, accepted);
  kept.changed();
  expect(outbox.read(key).map((message) => message.id)).toEqual([messageId]);
  expect(accepted).not.toHaveBeenCalled();

  line.answer().reject(new Error("Codex is not signed in."));
  await vi.waitFor(() => expect(outbox.read(key)[0]?.error).toBe("Codex is not signed in."));
  kept.changed();
  expect(outbox.read(key)[0]?.error, "still shown where it failed").toBe("Codex is not signed in.");

  outbox.retry(key, messageId);
  expect(outbox.read(key)[0]).not.toHaveProperty("error");
  expect(line.sent).toHaveLength(2);
  expect(accepted).not.toHaveBeenCalled();
  expect(kept.store.read(key), "never saved: only its start can send it again").toEqual([]);
  stop();
});
