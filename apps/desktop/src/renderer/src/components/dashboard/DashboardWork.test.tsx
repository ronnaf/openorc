import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ThreadSummary } from "@openorc/protocol";
import { useRouter } from "../../lib/router";
import { WaitingSection } from "./DashboardWork";

const runs = vi.hoisted(() => new Map<string, unknown>());
const call = vi.hoisted(() => vi.fn(async (_method: string, _params: unknown) => null));
vi.mock("../../lib/client", () => ({ useRun: (id: string | undefined) => (id ? runs.get(id) : undefined), useRpc: () => ({ data: undefined }) }));
vi.mock("../../lib/rpc", () => ({ core: { call } }));
vi.mock("../../lib/space-queries", () => ({ useSpaceProjects: () => ({ data: [{ id: "project-1", name: "studio" }] }) }));

/** A thread that waits on the person, asking `ask` in its live run. */
function waiting(id: string, ask: { approvalKind?: string; input: unknown; reason?: string; toolName?: string }, fields: Partial<ThreadSummary> = {}): ThreadSummary {
  const runId = `run-${id}`;
  runs.set(runId, { runId, live: true, turnOpen: true, blocks: [{ id: `approval-${id}`, kind: "approval", approvalId: `ask-${id}`, approvalKind: "command", ...ask }] });
  return { id, title: `Thread ${id}`, projectId: "project-1", agent: "claude", activity: "waiting", unread: false, session: "live", liveRunId: runId, lastActivityAt: 1, ...fields } as ThreadSummary;
}

const row = (id: string) => within(screen.getByText(`Thread ${id}`).closest<HTMLElement>(".dash-row")!);
const buttons = (id: string) =>
  row(id)
    .getAllByRole("button")
    .slice(1)
    .map((button) => button.textContent);

afterEach(() => {
  cleanup();
  runs.clear();
  vi.clearAllMocks();
});

test("a short one-line command is allowed or denied on its row, and the answer goes to its ask", async () => {
  render(<WaitingSection projectId={null} threads={[waiting("short", { input: { command: "pnpm add zod" } })]} />);
  expect(row("short").getByText("pnpm add zod")).toBeTruthy();
  expect(buttons("short")).toEqual(["Deny", "Allow once"]);

  fireEvent.click(row("short").getByRole("button", { name: "Allow once" }));
  expect(call).toHaveBeenCalledWith("approvals.resolve", { runId: "run-short", approvalId: "ask-short", decision: "allow" });
  await waitFor(() => expect(row("short").getByRole<HTMLButtonElement>("button", { name: "Deny" }).disabled).toBe(false));
  fireEvent.click(row("short").getByRole("button", { name: "Deny" }));
  expect(call).toHaveBeenLastCalledWith("approvals.resolve", { runId: "run-short", approvalId: "ask-short", decision: "deny" });
});

test("the agent's reason for a command leads its row, and one too long to show whole is reviewed in the thread", () => {
  const reason = "The install needs the network, which the sandbox blocks.";
  render(
    <WaitingSection
      projectId={null}
      threads={[waiting("reasoned", { input: { command: "pnpm install" }, reason }), waiting("wordy", { input: { command: "pnpm install" }, reason: `${reason} `.repeat(6) })]}
    />,
  );
  expect(row("reasoned").getByText(reason)).toBeTruthy();
  expect(buttons("reasoned")).toEqual(["Deny", "Allow once"]);
  expect(buttons("wordy")).toEqual(["Review"]);
});

test("a long command, another kind of request, a question, and an ask of someone else's thread are answered in the thread", () => {
  render(
    <WaitingSection
      projectId={null}
      threads={[
        waiting("long", { input: { command: `pnpm test && ${"x".repeat(160)}` } }),
        waiting("lines", { input: { command: "pnpm test\nrm -rf ~/work" } }),
        waiting("edit", { input: { file_path: "/tmp/a.ts", old_string: "a", new_string: "b" }, toolName: "Edit" }),
        waiting("question", { approvalKind: "user_input", input: { questions: [{ question: "Which port should it use?" }] } }),
        waiting("theirs", { input: { command: "pnpm add zod" } }, { owner: { brain: "hosted", reach: "live", heardAt: 1 } }),
      ]}
    />,
  );
  expect(["long", "lines", "edit", "question", "theirs"].map(buttons)).toEqual([["Review"], ["Review"], ["Review"], ["Answer"], ["Review"]]);
  expect(row("edit").getByText("Wants to use Edit")).toBeTruthy();
  expect(row("question").getByText("Which port should it use?")).toBeTruthy();

  fireEvent.click(row("theirs").getByRole("button", { name: "Review" }));
  expect(useRouter.getState().route).toMatchObject({ view: "thread", threadId: "theirs" });
  expect(call).not.toHaveBeenCalled();
});
