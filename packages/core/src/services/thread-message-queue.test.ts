import { runs, threadQueue, threads, type Db } from "@openorc/db";
import { LiveInputUnavailable } from "@openorc/agents";
import type { Run, Thread } from "@openorc/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { Logger } from "../transport.js";
import type { RunService } from "./runs.js";
import { ThreadMessageQueue } from "./thread-message-queue.js";

afterEach(() => vi.restoreAllMocks());

const REWINDING = "Wait for the rewind to finish before sending.";

/**
 * A queue whose run-1 is thread-1's, whose run refuses a message with `error` when given, whose rewind is under way when
 * `rewinding`, and whose thread sits in Resolved when `resolved`.
 */
function messageQueue({ error, rewinding = false, resolved = false }: { error?: Error; rewinding?: boolean; resolved?: boolean } = {}) {
  const steps: string[] = [];
  vi.spyOn(runs, "get").mockReturnValue({ id: "run-1", threadId: "thread-1" } as Run);
  vi.spyOn(threads, "get").mockReturnValue({ id: "thread-1", archivedAt: resolved ? 1 : null } as Thread);
  vi.spyOn(threads, "reopen").mockImplementation((_db, id) => {
    steps.push(`reopen ${id}`);
    return [];
  });
  vi.spyOn(threadQueue, "list").mockReturnValue([]);
  const sent: string[] = [];
  const queued: unknown[] = [];
  const runService = {
    send: async (_runId: string, text: string) => {
      steps.push("send");
      if (error) throw error;
      sent.push(text);
    },
  } as unknown as RunService;
  const queue = new ThreadMessageQueue(
    {} as Db,
    runService,
    () => {},
    {} as Logger,
    () => {},
    () => Promise.reject(new Error("A message to a run never starts a new one.")),
    (input) => {
      steps.push("queue");
      queued.push(input);
      return { messageId: "queued-1" };
    },
    () => {},
    (threadId) => {
      if (rewinding) throw new Error(REWINDING);
      steps.push(`arrive ${threadId}`);
      return () => void steps.push(`arrived ${threadId}`);
    },
  );
  return { send: queue.sendToRun.bind(queue), queueAutomatic: queue.queueAutomatic.bind(queue), steps, sent, queued };
}

it("holds a message in the queue when the running turn can't take one now, such as while it waits on an approval", async () => {
  const run = messageQueue({ error: new LiveInputUnavailable("Wait for the turn to finish.") });
  await expect(run.send("run-1", "Also check the docs.", ["/tmp/shot.png"])).resolves.toBeUndefined();
  expect(run.queued).toEqual([{ threadId: "thread-1", text: "Also check the docs.", attachments: ["/tmp/shot.png"], requestKey: expect.any(String), origin: "person" }]);
});

it("sends into the turn when it can, and still reports a failure that waiting would not fix", async () => {
  const live = messageQueue();
  await live.send("run-1", "Go on.");
  expect([live.sent, live.queued]).toEqual([["Go on."], []]);

  const resting = messageQueue({ error: new Error("Provider connection failed.") });
  await expect(resting.send("run-1", "Hello")).rejects.toThrow("Provider connection failed.");
  expect(resting.queued).toEqual([]);
});

it.each(["Cursor is disabled.", "Attachment could not be read.", "The provider disconnected after accepting input."])("does not hide a send failure in the queue: %s", async (message) => {
  const run = messageQueue({ error: new Error(message) });
  await expect(run.send("run-1", "Hello")).rejects.toThrow(message);
  expect(run.queued).toEqual([]);
});

it("holds off a rewind of the run's conversation until the message is in, queued or refused", async () => {
  const live = messageQueue();
  await live.send("run-1", "Go on.");
  expect(live.steps).toEqual(["arrive thread-1", "send", "arrived thread-1"]);

  const waiting = messageQueue({ error: new LiveInputUnavailable("Wait for the turn to finish.") });
  await waiting.send("run-1", "Go on.");
  expect(waiting.steps).toEqual(["arrive thread-1", "send", "queue", "arrived thread-1"]);

  const failing = messageQueue({ error: new Error("Provider connection failed.") });
  await expect(failing.send("run-1", "Go on.")).rejects.toThrow("Provider connection failed.");
  expect(failing.steps).toEqual(["arrive thread-1", "send", "arrived thread-1"]);
});

it("brings a resolved thread back before the person's message goes into its run", async () => {
  const run = messageQueue({ resolved: true });
  await run.send("run-1", "Go on.");
  expect(run.steps).toEqual(["arrive thread-1", "reopen thread-1", "send", "arrived thread-1"]);
});

it("sends nothing while a rewind changes the run's conversation", async () => {
  const run = messageQueue({ rewinding: true, resolved: true });
  await expect(run.send("run-1", "Go on.")).rejects.toThrow(REWINDING);
  expect([run.steps, run.sent, run.queued]).toEqual([[], [], []]);
});

it("queues the app's own message under the key it is given, so the same one passed again is no second message, and under a fresh key otherwise", () => {
  const { queueAutomatic, queued } = messageQueue();
  queueAutomatic("thread-1", "Approve the plan", "team-answer:report-1");
  queueAutomatic("thread-1", "Move it to Review");
  expect(queued).toEqual([
    { threadId: "thread-1", text: "Approve the plan", requestKey: "team-answer:report-1", origin: "automatic" },
    { threadId: "thread-1", text: "Move it to Review", requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/), origin: "automatic" },
  ]);
});
