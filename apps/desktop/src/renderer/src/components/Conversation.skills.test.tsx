import { cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { WORKSPACE_ID, type Project, type ThreadSummary } from "@openorc/protocol";
import { Conversation } from "./Conversation";

const skills = vi.hoisted(() => ({ useSkillCommands: vi.fn(() => ({ commands: [], onCommandsWanted: () => {} })) }));
vi.mock("../lib/skill-commands", () => skills);
vi.mock("../lib/rpc", () => ({
  core: new Proxy({ call: vi.fn() } as Record<string, unknown>, { get: (target, key: string) => (key in target ? target[key] : () => () => undefined) }),
}));
const answers = vi.hoisted(() => ({ accounts: [{ id: "claude-cli" }], separate: false }));
const composer = vi.hoisted(() => ({ disabledReason: undefined as string | null | undefined }));
vi.mock("../lib/client", async (original) => ({
  ...(await original<object>()),
  useRpc: (method: string, _params: unknown, options?: { enabled?: boolean }) => {
    const reads: Record<string, unknown> = {
      "claude.accounts.list": { defaultId: "claude-cli", accounts: answers.accounts },
      "app.settings.get": { claudeAccountsSeparate: answers.separate },
    };
    const data = options?.enabled === false ? undefined : reads[method];
    return { data, isLoading: false, isPending: false, isError: false, error: null, refetch: () => undefined };
  },
  useRpcMutation: () => ({ mutate: () => undefined, mutateAsync: async () => undefined, isPending: false, error: null }),
  invalidateTags: () => undefined,
}));
vi.mock("./Composer", async (original) => ({
  ...(await original<object>()),
  Composer: (props: { disabledReason?: string | null }) => {
    composer.disabledReason = props.disabledReason;
    return null;
  },
}));
afterEach(() => {
  cleanup();
  answers.accounts = [{ id: "claude-cli" }];
  answers.separate = false;
});

const workspace = { id: WORKSPACE_ID, name: "Workspace", rootPath: "/data/workspace" } as Project;
const conversation = (thread: Partial<ThreadSummary>, project: Project) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Conversation
        scope={{
          kind: "thread",
          thread: { id: "thread", title: "t", agent: "claude", model: "claude-fable-5-1", mode: "act", permissionMode: "review", activity: "idle", queued: [], ...thread } as ThreadSummary,
        }}
        project={project}
      />
    </QueryClientProvider>,
  );

it("asks for a conversation's skills where it works, which the core finds: an Orcling's folder or a worktree's branch", () => {
  conversation({ projectId: WORKSPACE_ID, orclingId: "rini", workingDirectory: "/data/orclings/rini" }, workspace);
  expect(skills.useSkillCommands).toHaveBeenLastCalledWith({ kind: "thread", id: "thread" }, "claude");
  cleanup();
  conversation({ projectId: "project", workspaceMode: "worktree", worktreePath: "/worktrees/feature" }, { id: "project", name: "Project", rootPath: "/code/project" } as Project);
  expect(skills.useSkillCommands).toHaveBeenLastCalledWith({ kind: "thread", id: "thread" }, "claude");
});

it("on a Claude account that was removed while accounts are kept separate, says Claude can't continue and asks for no skills as that account", () => {
  answers.separate = true;
  conversation({ projectId: WORKSPACE_ID, claudeAccountId: "gone" }, workspace);
  expect(composer.disabledReason).toBe("This conversation's Claude account was removed, so Claude can't continue it.");
  expect(skills.useSkillCommands).toHaveBeenLastCalledWith({ kind: "thread", id: "thread" }, null);
});
