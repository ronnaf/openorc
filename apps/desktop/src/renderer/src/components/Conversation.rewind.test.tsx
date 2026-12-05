import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, Project, Run, ThreadSummary } from "@openorc/protocol";
import { runs as runStore } from "../lib/client";
import { core } from "../lib/rpc";
import { Conversation } from "./Conversation";

const queries = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../lib/rpc", () => ({
  core: new Proxy({ call: vi.fn() } as Record<string, unknown>, { get: (target, key: string) => (key in target ? target[key] : () => () => undefined) }),
}));
vi.mock("../lib/client", async (original) => ({
  ...(await original<object>()),
  useRpc: (method: string) => ({ data: queries.get(method), isLoading: false, isPending: false, isError: false, error: null, refetch: () => undefined }),
}));
vi.mock("./AgentOrb", () => ({ AgentOrb: () => null }));
Object.assign(globalThis, {
  IntersectionObserver: class {
    observe() {}
    disconnect() {}
  },
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
});

const project = { id: "project", name: "project", rootPath: "/tmp/project" } as Project;
const run = { id: "A", threadId: "thread", taskId: null, agent: "claude", model: "opus", mode: "act", permissionMode: "trusted", state: "completed", startedAt: 1000, endedAt: 2000 } as unknown as Run;
const thread = (overrides: Partial<ThreadSummary>) =>
  ({
    id: "thread",
    projectId: "project",
    title: "t",
    agent: "claude",
    model: "opus",
    effort: null,
    fastMode: false,
    mode: "act",
    permissionMode: "trusted",
    workspaceMode: "current",
    activity: "idle",
    queued: [],
    ...overrides,
  }) as unknown as ThreadSummary;
const turn = (runId: string): AgentEvent[] => [
  { type: "session.started", runId, ts: 1, agent: "claude", externalSessionId: runId, model: "opus", eventId: `${runId}-1` },
  { type: "message.completed", runId, ts: 2, messageId: "m1", role: "user", text: "First", eventId: `${runId}-2` },
  { type: "message.completed", runId, ts: 3, messageId: "reply", role: "assistant", text: "Done", eventId: `${runId}-3` },
  { type: "turn.completed", runId, ts: 4, turnId: "turn", status: "success", durationMs: 1, eventId: `${runId}-4` },
  { type: "session.completed", runId, ts: 5, status: "success", durationMs: 4, eventId: `${runId}-5` },
];

/** Opens the conversation over the given runs, settled. */
async function open(summary: Partial<ThreadSummary>, runs: Run[]) {
  queries.set("runs.listForThread", runs);
  queries.set("threads.rewindBlocked", { messageIds: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Conversation scope={{ kind: "thread", thread: thread(summary) }} project={project} />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
  act(() => runStore.flush());
}

beforeEach(() => {
  runStore.reset();
  queries.clear();
  vi.mocked(core.call).mockReset();
  vi.mocked(core.call).mockImplementation((async (method: string, params: { runId: string }) => {
    if (method === "events.page") return { events: turn(params.runId), fromTurn: 0, live: false };
    return undefined;
  }) as never);
});
afterEach(cleanup);

it("offers Rewind on the user's message, and marks where the conversation was rewound after its run", async () => {
  await open({ rewinds: [{ id: "latest", afterRunId: "A", branch: "rewound", undoable: true }] }, [run]);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Rewind" })).toHaveLength(1));
  expect(screen.getByRole("button", { name: "Rewind" }).closest(".journal-message")?.textContent).toContain("First");
  expect(screen.getAllByRole("note").map((note) => note.textContent)).toEqual(["Rewound here · Undo rewind"]);
});

it("keeps Undo in a conversation rewound to its first message, which shows nothing else", async () => {
  await open({ rewinds: [{ id: "latest", afterRunId: null, branch: "rewound", undoable: true }] }, []);
  expect(screen.getByRole("note").textContent).toBe("Rewound here · Undo rewind");
  fireEvent.click(screen.getByRole("button", { name: "Undo rewind" }));
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("threads.rewindSwitch", { id: "thread", rewindId: "latest", to: "original" }));
});
