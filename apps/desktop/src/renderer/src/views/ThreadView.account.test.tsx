import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { localReviewThread, reviewProject } from "../components/test-fixtures/hosted-review";
import { useClaudeAccountId } from "../lib/claude-account";
import { ThreadView } from "./ThreadView";

const shown = vi.hoisted(() => ({ claudeAccountId: "work" as string | null }));
vi.mock("../lib/space-queries", () => ({ useUnavailableThread: () => null, useSpaceThread: () => ({ data: { ...localReviewThread, claudeAccountId: shown.claudeAccountId }, isSuccess: true }) }));
vi.mock("../lib/client", () => ({
  useRpc: (method: string) => {
    const reads: Record<string, unknown> = {
      "projects.get": reviewProject,
      "claude.accounts.list": { defaultId: "claude-cli", accounts: [{ id: "claude-cli" }, { id: "work" }] },
    };
    return { data: reads[method] ?? [], isSuccess: true };
  },
  useRpcMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("../lib/read-while-shown", () => ({ useReadWhileShown: () => {} }));
vi.mock("../components/Conversation", () => ({ Conversation: () => <div>Reads as {useClaudeAccountId() ?? "the default account"}</div> }));
vi.mock("../components/ThreadHeader", () => ({ ThreadHeader: () => null, ThreadHeaderPlaceholder: () => null }));
vi.mock("./ThreadFailure", () => ({ ThreadFailure: () => null }));
vi.mock("./UnavailableThread", () => ({ UnavailableThread: () => null }));
afterEach(cleanup);

it("has a conversation read models and settings as its own Claude account, or the default once that account was removed", () => {
  render(<ThreadView threadId="example-thread" first last focused />);
  expect(screen.getByText("Reads as work")).toBeTruthy();
  cleanup();
  shown.claudeAccountId = "gone";
  render(<ThreadView threadId="example-thread" first last focused />);
  expect(screen.getByText("Reads as the default account")).toBeTruthy();
});
