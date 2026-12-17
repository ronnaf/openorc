// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { QueuedMessage } from "@openorc/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { OutgoingMessage, SubmitPlan, SubmitRequest } from "./conversation-submit.js";
import { createOutbox, queuedWithOutgoing, useOutbox, useOutgoing, withOutgoing, type Outgoing, type OutboxStore } from "./outbox.js";
import { emptyRun, type Block, type RunTranscript } from "./transcript.js";
import { workTurns } from "./work-transcript.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const request: Omit<SubmitRequest, "now"> = {
  target: { kind: "thread", threadId: "home" },
  working: false,
  live: true,
  activeRun: { id: "run-1", agent: "codex", mode: "act", permissionMode: "autonomous" },
  agentsUsed: ["codex"],
  choice: { agent: "codex", model: "fixture", effort: null, fastMode: false },
  mode: "act",
  permission: "autonomous",
  permissionReady: true,
  compacting: false,
  waitForSave: async () => undefined,
};

const MAC_AWAY = "Your Mac did not answer in time.";
/** As a phone reads a call its link lost: no answer came. */
const macAway = (error: unknown) => error instanceof Error && error.message === MAC_AWAY;

type Call = { request: SubmitRequest; message: OutgoingMessage; reply: { resolve(kind: SubmitPlan["kind"]): void; reject(error: Error): void } };

function setup(queued: QueuedMessage[] = [], outbox = createOutbox<string>(), status = vi.fn(async (_request: Omit<SubmitRequest, "now">, _id: string): Promise<boolean | null> => false)) {
  const calls: Call[] = [];
  const giveBack = vi.fn();
  const submitter = {
    status,
    submit: (sent: SubmitRequest, message: OutgoingMessage) => new Promise<SubmitPlan["kind"]>((resolve, reject) => calls.push({ request: sent, message, reply: { resolve, reject } })),
  };
  let ids = 0;
  const hook = renderHook(
    ({ current, run }: { current: Omit<SubmitRequest, "now">; run: RunTranscript | null }) => {
      const { send } = useOutbox(outbox, { key: "home", submitter, request: current, newId: () => `id-${++ids}`, giveBack });
      const outgoing = useOutgoing(outbox, "home", run, queued);
      return { send, shown: withOutgoing(run, outgoing), queue: queuedWithOutgoing(queued, outgoing) };
    },
    { initialProps: { current: request, run: null as RunTranscript | null } },
  );
  return { calls, outbox, giveBack, hook };
}

const recorded = (id: string, text: string): RunTranscript => {
  const block: Block = { id, kind: "message", role: "user", text, streaming: false, at: 1 };
  return { ...emptyRun("run-1"), blocks: [block], blockIndex: new Map([[id, 0]]) };
};

it("shows a message at once under the id the Mac records it with, which the recorded copy takes over", async () => {
  const { calls, hook } = setup();
  act(() => hook.result.current.send({ ...request, now: true }, { text: "hey", attachments: [] }, "hey"));
  expect(hook.result.current.shown!.blocks).toMatchObject([{ id: "user-id-1", role: "user", text: "hey", pending: true }]);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.message.messageId).toBe("user-id-1");

  hook.rerender({ current: request, run: recorded("user-id-1", "hey") });
  expect(hook.result.current.shown!.blocks).toEqual([expect.not.objectContaining({ pending: true })]);
});

it("keeps a message that did not go where it shows, sends it again under the same id on Retry, and gives it back on Edit", async () => {
  const { calls, outbox, giveBack, hook } = setup();
  act(() => hook.result.current.send({ ...request, now: true }, { text: "see this", attachments: [] }, "draft words"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error("offline")));
  expect(hook.result.current.shown!.blocks).toMatchObject([{ text: "see this", failed: "offline" }]);
  expect(giveBack).not.toHaveBeenCalled();

  const retriedAt = Date.now() + 60_000;
  vi.spyOn(Date, "now").mockReturnValue(retriedAt);
  act(() => outbox.retry("home", "user-id-1"));
  vi.restoreAllMocks();
  expect(hook.result.current.shown!.blocks[0]).not.toHaveProperty("failed");
  expect(hook.result.current.shown!.blocks[0], "sent again now, so its turn counts from the retry").toMatchObject({ at: retriedAt });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.message.messageId).toBe("user-id-1");
  await act(async () => calls[1]!.reply.reject(new Error("still offline")));

  act(() => outbox.edit("home", "user-id-1"));
  expect(giveBack).toHaveBeenCalledWith("draft words", null);
  expect(hook.result.current.shown).toBeNull();
});

it("throws a send that cannot be planned before anything shows", () => {
  const { hook } = setup();
  expect(() => hook.result.current.send({ ...request, choice: null, now: false }, { text: "hey", attachments: [] }, "hey")).toThrow("Choose a model first.");
  expect(hook.result.current.shown).toBeNull();
});

it("shows a message that waits for the running turn in the queue until the Mac's queue holds it, and gives it back if it can't join", async () => {
  const before: QueuedMessage = { id: "earlier", text: "first", attachments: [], queuedAt: 1 };
  const { calls, giveBack, hook } = setup([before]);
  const working = { ...request, working: true };
  hook.rerender({ current: working, run: null });
  act(() => hook.result.current.send({ ...working, now: false }, { text: "after this", attachments: [] }, "after this"));
  expect(hook.result.current.shown).toBeNull();
  expect(hook.result.current.queue.map((entry) => entry.text)).toEqual(["first", "after this"]);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error("Queue is full")));
  expect(hook.result.current.queue.map((entry) => entry.text)).toEqual(["first"]);
  expect(giveBack).toHaveBeenCalledWith("after this", "Queue is full");
});

it("keeps a queued message whose answer was lost under its id until the Mac says, rather than giving it back to be sent under a new one", async () => {
  vi.useFakeTimers();
  const store = textStore();
  let reachable = false;
  const status = vi.fn(async (_request: Omit<SubmitRequest, "now">, _id: string) => {
    if (!reachable) throw new Error(MAC_AWAY);
    return true;
  });
  const { calls, giveBack, hook } = setup([], createOutbox(store, macAway), status);
  const working = { ...request, working: true };
  hook.rerender({ current: working, run: null });
  act(() => hook.result.current.send({ ...working, now: false }, { text: "after this", attachments: [] }, "after this"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error("The connection to your Mac dropped before it answered.")));
  await vi.waitFor(() => expect(status).toHaveBeenCalledWith(expect.anything(), "user-id-1"));
  expect(giveBack, "the Mac may hold it: words sent again would queue it twice").not.toHaveBeenCalled();
  expect(
    hook.result.current.queue.map((entry) => entry.text),
    "still on its way",
  ).toEqual(["after this"]);
  expect(store.kept.has("home/user-id-1"), "kept through a quit").toBe(true);

  reachable = true;
  await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
  expect(store.kept.size).toBe(0);
  expect(hook.result.current.queue).toEqual([]);
  expect(giveBack).not.toHaveBeenCalled();
  expect(calls, "never sent again").toHaveLength(1);
  vi.useRealTimers();
});

it("counts a send whose answer was lost as landed when the Mac holds it", async () => {
  const store = textStore();
  const status = vi.fn(async () => true);
  const { calls, outbox, giveBack, hook } = setup([], createOutbox(store, macAway), status);
  act(() => hook.result.current.send({ ...request, now: true }, { text: "see this", attachments: [] }, "see this"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error(MAC_AWAY)));
  await vi.waitFor(() => expect(outbox.read("home")).toMatchObject([{ id: "user-id-1", landedAt: expect.any(Number) }]));
  expect(hook.result.current.shown!.blocks[0]).not.toHaveProperty("failed");
  expect(store.kept.size, "nothing left to ask the Mac about").toBe(0);
  expect(giveBack).not.toHaveBeenCalled();
});

it("settles a send as not taken when the Mac refuses the question, rather than leaving it on its way", async () => {
  const status = vi.fn(async () => {
    throw new Error("The sending account changed.");
  });
  const { calls, outbox, hook } = setup([], createOutbox(textStore(), macAway), status);
  act(() => hook.result.current.send({ ...request, now: true }, { text: "see this", attachments: [] }, "see this"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error("offline")));
  await vi.waitFor(() => expect(hook.result.current.shown!.blocks).toMatchObject([{ id: "user-id-1", failed: "offline" }]));
  act(() => outbox.retry("home", "user-id-1"));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.message.messageId).toBe("user-id-1");
});

it("offers Retry and Edit on a send cut off by a quit once its Mac refuses to say whether it arrived", async () => {
  vi.useFakeTimers();
  const store = textStore();
  store.put("home", sent("user-cut-off", 5));
  const status = vi.fn(async () => {
    throw new Error("The sending account changed.");
  });
  const { hook } = setup([], createOutbox(store, macAway), status);
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  expect(hook.result.current.shown?.blocks).toMatchObject([{ id: "user-cut-off", failed: "The message wasn’t received." }]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
  expect(status).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});

it("records a cloud message under its own request id, and a task's send keeps the task it was sent with", async () => {
  const { calls, hook } = setup();
  const task = { context: { id: "task-1", ifRevision: 4 }, requestId: "task-request" };
  act(() => hook.result.current.send({ ...request, task, now: false }, { text: "my task", attachments: [] }, "my task"));
  hook.rerender({ current: { ...request, task: { context: { id: "task-2", ifRevision: 1 }, requestId: "next" } }, run: null });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.request.task).toEqual(task);
  expect(hook.result.current.shown!.blocks[0]!.id).toBe("task-request");

  await act(async () => calls[0]!.reply.resolve("continue"));
  act(() => hook.result.current.send({ ...request, now: false }, { text: "files", attachments: ["/hosted/f1"], requestId: "exact" }, "files"));
  expect(hook.result.current.shown!.blocks.at(-1)!.id).toBe("exact");
});

it("sends a second quick message only after the first took hold, planned on what the conversation then shows", async () => {
  const { calls, hook } = setup();
  act(() => hook.result.current.send({ ...request, now: true }, { text: "one", attachments: [] }, "one"));
  act(() => hook.result.current.send({ ...request, now: true }, { text: "two", attachments: [] }, "two"));
  expect(hook.result.current.shown!.blocks.map((block) => block.kind === "message" && block.text)).toEqual(["one", "two"]);
  await vi.waitFor(() => expect(calls).toHaveLength(1));

  await act(async () => calls[0]!.reply.resolve("continue"));
  hook.rerender({ current: { ...request, working: true }, run: null });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.request.working).toBe(true);
  expect(calls[1]!.message.text).toBe("two");
});

it("waits behind a message that started a new run until its turn shows as working, so the next one joins it", async () => {
  const { calls, hook } = setup();
  act(() => hook.result.current.send({ ...request, now: false }, { text: "one", attachments: [] }, "one"));
  act(() => hook.result.current.send({ ...request, now: false }, { text: "two", attachments: [] }, "two"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.resolve("start"));

  // The new run shows before its turn does: a send planned now would start a second process, which the Mac refuses.
  const started = { ...request, activeRun: { ...request.activeRun!, id: "run-2" } };
  hook.rerender({ current: started, run: null });
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 200))));
  expect(calls).toHaveLength(1);

  hook.rerender({ current: { ...started, working: true }, run: null });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.request).toMatchObject({ working: true, activeRun: { id: "run-2" } });
});

/** A store as an app's is: what it keeps is text, read again by an outbox made after a reload. */
function textStore(): OutboxStore<string> & { kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return {
    kept,
    read: (key) => [...kept].filter(([k]) => k.startsWith(key + "/")).map(([, value]) => JSON.parse(value) as Outgoing<string>),
    put: (key, message) => void kept.set(key + "/" + message.id, JSON.stringify(message)),
    remove: (key, id) => void kept.delete(key + "/" + id),
  };
}

it("keeps a message that did not go through a reload, where Retry and Edit still work, and forgets it once it is taken", async () => {
  const store = textStore();
  const first = setup([], createOutbox(store));
  act(() => first.hook.result.current.send({ ...request, now: true }, { text: "keep these words", attachments: ["/tmp/shot.png"] }, "draft words"));
  expect(store.kept.size).toBe(1);
  await vi.waitFor(() => expect(first.calls).toHaveLength(1));
  await act(async () => first.calls[0]!.reply.reject(new Error("offline")));
  expect(store.kept.get("home/user-id-1")).toContain("keep these words");
  first.hook.unmount();

  const reloaded = setup([], createOutbox(store));
  expect(reloaded.hook.result.current.shown!.blocks).toMatchObject([{ id: "user-id-1", text: expect.stringContaining("keep these words"), failed: "offline", attachments: ["/tmp/shot.png"] }]);
  act(() => reloaded.outbox.retry("home", "user-id-1"));
  await vi.waitFor(() => expect(reloaded.calls).toHaveLength(1));
  expect(reloaded.calls[0]!.message).toMatchObject({ text: "keep these words", attachments: ["/tmp/shot.png"], messageId: "user-id-1" });
  await act(async () => reloaded.calls[0]!.reply.reject(new Error("still offline")));
  expect(store.kept.get("home/user-id-1")).toContain("still offline");
  reloaded.hook.unmount();

  const again = setup([], createOutbox(store));
  act(() => again.outbox.edit("home", "user-id-1"));
  expect(again.giveBack).toHaveBeenCalledWith("draft words", null);
  expect(store.kept.size).toBe(0);
  expect(setup([], createOutbox(store)).hook.result.current.shown).toBeNull();
});

it("forgets a kept message once Retry sends it", async () => {
  const store = textStore();
  const { calls, outbox, hook } = setup([], createOutbox(store));
  act(() => hook.result.current.send({ ...request, now: true }, { text: "hey", attachments: [] }, "hey"));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await act(async () => calls[0]!.reply.reject(new Error("offline")));
  expect(store.kept.size).toBe(1);
  act(() => outbox.retry("home", "user-id-1"));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  await act(async () => calls[1]!.reply.resolve("continue"));
  expect(store.kept.size).toBe(0);
});

it("restores a held Retry after quitting, then removes it when history records that exact ID", async () => {
  const store = textStore();
  const first = setup([], createOutbox(store));
  act(() => first.hook.result.current.send({ ...request, now: true }, { text: "before quit", attachments: [] }, "draft"));
  await vi.waitFor(() => expect(first.calls).toHaveLength(1));
  await act(async () => first.calls[0]!.reply.reject(new Error("offline")));
  act(() => first.outbox.retry("home", "user-id-1"));
  await vi.waitFor(() => expect(first.calls).toHaveLength(2));
  act(() => first.outbox.edit("home", "user-id-1"));
  expect(first.giveBack).not.toHaveBeenCalled();
  first.hook.unmount();

  const reopened = setup([], createOutbox(store));
  expect(reopened.hook.result.current.shown?.blocks).toMatchObject([{ id: "user-id-1", pending: true }]);
  expect(reopened.hook.result.current.shown?.blocks[0]).not.toHaveProperty("failed");
  reopened.hook.rerender({ current: request, run: { ...recorded("user-id-1", "before quit"), blockIndex: new Map() } });
  expect(reopened.hook.result.current.shown?.blocks).toHaveLength(1);
  expect(reopened.outbox.read("home")).toEqual([]);
  expect(store.kept.size).toBe(0);
  act(() => reopened.outbox.retry("home", "user-id-1"));
  expect(reopened.calls).toHaveLength(0);
  await act(async () => first.calls[1]!.reply.reject(new Error("lost acknowledgement")));
  expect(store.kept.size).toBe(0);
});

const said = (id: string, role: "user" | "assistant", at: number): Block => ({ id, kind: "message", role, text: id, streaming: false, at });
const sent = (id: string, at: number, failed?: { error: string; failedAt: number }): Outgoing<string> => ({
  id,
  text: id,
  attachments: [],
  at,
  place: "conversation",
  now: false,
  message: { text: id, attachments: [] },
  task: undefined,
  draft: id,
  ...failed,
});
const conversation = (...blocks: Block[]): RunTranscript => ({ ...emptyRun("run-1"), blocks, blockIndex: new Map(blocks.map((block, index) => [block.id, index])) });

it("keeps a message that did not go where it failed, above a later message whose turn runs, which stays the last turn", () => {
  const done: Block = { id: "done", kind: "status", text: "turn finished in 1.0s", tone: "muted", boundary: "turn", at: 12 };
  const run = conversation(said("ask-1", "user", 1), said("answer-1", "assistant", 2), done, said("ask-2", "user", 20), said("working-on-2", "assistant", 21));
  const shown = withOutgoing(run, [sent("did-not-go", 9, { error: "offline", failedAt: 10 }), sent("on-its-way", 22)])!;
  expect(shown.blocks.map((block) => block.id)).toEqual(["ask-1", "answer-1", "done", "did-not-go", "ask-2", "working-on-2", "on-its-way"]);
  expect([...shown.blockIndex]).toEqual(shown.blocks.map((block, index) => [block.id, index]));

  // It stands apart from the turn after it, which is the last and starts at its own message.
  const running = withOutgoing(run, [sent("did-not-go", 9, { error: "offline", failedAt: 10 })])!;
  expect(workTurns(running.blocks).map((turn) => turn.blocks.map((block) => block.id))).toEqual([["ask-1", "answer-1", "done"], ["did-not-go"], ["ask-2", "working-on-2"]]);
});

it("leaves a message that did not go last while nothing was recorded after it, and two of them in the order they were sent", () => {
  const run = conversation(said("ask-1", "user", 1), said("answer-1", "assistant", 2));
  const shown = withOutgoing(run, [sent("first", 5, { error: "offline", failedAt: 6 }), sent("second", 7, { error: "offline", failedAt: 8 })])!;
  expect(shown.blocks.map((block) => block.id)).toEqual(["ask-1", "answer-1", "first", "second"]);
  const later = conversation(...run.blocks, said("ask-2", "user", 20));
  expect(withOutgoing(later, [sent("first", 5, { error: "offline", failedAt: 6 }), sent("second", 7, { error: "offline", failedAt: 8 })])!.blocks.map((block) => block.id)).toEqual([
    "ask-1",
    "answer-1",
    "first",
    "second",
    "ask-2",
  ]);
});

it("recovers the first pending RPC and the send still behind it, by ID even when the words match", async () => {
  const store = textStore();
  const first = setup([], createOutbox(store));
  act(() => {
    for (const draft of ["first draft", "second draft"]) first.hook.result.current.send({ ...request, now: false }, { text: "same words", attachments: [] }, draft);
  });
  expect(store.kept.size).toBe(2);
  await vi.waitFor(() => expect(first.calls).toHaveLength(1));
  first.hook.unmount();
  const queue = [{ id: "queue-row", requestKey: "user-id-2", text: "same words", attachments: [], queuedAt: 1 }];
  const restored = setup(queue, createOutbox(store));
  expect(restored.outbox.read("home").map((row) => row.draft)).toEqual(["first draft"]);
  expect(store.kept.size).toBe(1);
  restored.hook.rerender({ current: request, run: recorded("user-id-1", "same words") });
  expect(store.kept.size).toBe(0);
});

it("leaves the composer owning its draft if the first recovery write fails", () => {
  const store = textStore();
  store.put = () => {
    throw new Error("Quota exceeded");
  };
  const first = setup([], createOutbox(store));
  expect(() => first.hook.result.current.send({ ...request, now: false }, { text: "quota", attachments: [] }, "quota")).toThrow("Quota exceeded");
  expect(first.outbox.read("home")).toEqual([]);
  expect(first.calls).toHaveLength(0);
});

it.each([true, false])("withholds Edit and Retry in another renderer until the core settles the pending ID (accepted %s)", async (accepted) => {
  const store = textStore();
  const first = setup([], createOutbox(store));
  act(() => first.hook.result.current.send({ ...request, now: true }, { text: "slow send", attachments: [] }, "original draft"));
  await vi.waitFor(() => expect(first.calls).toHaveLength(1));
  let settle!: (value: boolean) => void;
  const status = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
  );
  const other = setup([], createOutbox(store), status);
  expect(other.hook.result.current.shown?.blocks[0]).not.toHaveProperty("failed");
  act(() => {
    other.outbox.edit("home", "user-id-1");
    other.outbox.retry("home", "user-id-1");
  });
  expect(other.giveBack).not.toHaveBeenCalled();
  expect(other.calls).toHaveLength(0);
  await vi.waitFor(() => expect(status).toHaveBeenCalledWith(expect.objectContaining({ target: request.target }), "user-id-1"));
  await act(async () => settle(accepted));
  if (accepted) expect(store.kept.size).toBe(0);
  else {
    act(() => other.outbox.edit("home", "user-id-1"));
    expect(other.giveBack).toHaveBeenCalledWith("original draft", null);
  }
});

it("offers Retry and Edit on a send cut off by a quit once its Mac says it keeps no record to ask, rather than asking for good", async () => {
  vi.useFakeTimers();
  const store = textStore();
  store.put("home", sent("user-cut-off", 5));
  const status = vi.fn(async () => null);
  const { outbox, giveBack, hook } = setup([], createOutbox(store), status);
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  expect(hook.result.current.shown?.blocks).toMatchObject([{ id: "user-cut-off", failed: "Couldn’t confirm this message arrived." }]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
  expect(status).toHaveBeenCalledTimes(1);
  act(() => outbox.edit("home", "user-cut-off"));
  expect(giveBack).toHaveBeenCalledWith("user-cut-off", null);
  vi.useRealTimers();
});

it("keeps a previous build’s unconfirmed send pending when its Mac cannot answer", async () => {
  const store = textStore();
  store.put("home", { ...sent("user-legacy", 5), error: "Delivery hasn’t been confirmed." });
  const offline = vi.fn(async () => {
    throw new Error(MAC_AWAY);
  });
  const first = setup([], createOutbox(store, macAway), offline);
  await vi.waitFor(() => expect(offline).toHaveBeenCalled());
  expect(first.hook.result.current.shown?.blocks[0]).not.toHaveProperty("failed");
  act(() => first.outbox.edit("home", "user-legacy"));
  expect(first.giveBack).not.toHaveBeenCalled();
  first.hook.unmount();
  setup(
    [],
    createOutbox(store),
    vi.fn(async () => true),
  );
  await vi.waitFor(() => expect(store.kept.size).toBe(0));
});
