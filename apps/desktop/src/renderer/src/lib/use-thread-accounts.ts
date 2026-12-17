import { useMemo } from "react";
import { cloudAccountChoices, KEPT_SEPARATE, projectAccountChoice, type ConversationClaudeAccounts } from "@openorc/client";
import { isHarnessId, type AccountStatus, type Project, type ThreadSummary, type TurnAccountSettings } from "@openorc/protocol";
import type { PickerAccounts } from "../components/ModelPickerAccounts";
import { useAccountsSeparate } from "./accounts-separate";
import { useClaudeAccountId } from "./claude-account";
import { useRpc, useRpcMutation } from "./client";

type QueueClaudeAccount = (change: () => Promise<unknown>) => void;

/**
 * A conversation's Claude accounts for its model picker: the project's choices, plus the thread's own when the project
 * stopped using it, so it stays listed until the thread moves. Choosing one moves the conversation between turns; the
 * next message resumes its session there. An Orcling keeps its own account.
 */
export function useThreadAccounts(thread: ThreadSummary | null, project: Pick<Project, "id" | "name" | "settings"> | null, queueClaudeAccount?: QueueClaudeAccount): PickerAccounts | undefined {
  const mac = useMacThreadAccounts(thread, project, queueClaudeAccount);
  const cloud = useCloudThreadAccounts(thread);
  return thread?.owner?.brain === "hosted" ? cloud : mac;
}

/** This Mac's Claude accounts, as a conversation whose next message goes to Claude checks its own against them; none until listed. */
export function useConversationClaudeAccounts(claude: boolean): ConversationClaudeAccounts | undefined {
  const separate = useAccountsSeparate();
  const list = useRpc("claude.accounts.list", {}, { enabled: claude }).data;
  return useMemo(() => (claude && list ? { listed: list.accounts, separate } : undefined), [claude, list, separate]);
}

function useMacThreadAccounts(thread: ThreadSummary | null, project: Pick<Project, "id" | "name" | "settings"> | null, queueClaudeAccount?: QueueClaudeAccount): PickerAccounts | undefined {
  const scoped = useClaudeAccountId();
  const separate = useAccountsSeparate();
  const local = thread && thread.owner?.brain !== "hosted" && !thread.teamInstanceId;
  // The composer browses providers before choosing one. The overview only describes the active agent.
  const shown = local && (thread.agent === "claude" || separate || Boolean(queueClaudeAccount));
  const list = useRpc("claude.accounts.list", {}, { enabled: Boolean(shown) }).data;
  const switching = useRpcMutation("threads.switchClaudeAccount");
  if (!thread || !shown || !list) return undefined;
  const choice = projectAccountChoice(project, list);
  const browsing = thread.agent !== "claude" && !separate;
  const current = scoped ?? thread.claudeAccountId ?? list.defaultId;
  const outside = !browsing && choice.restricted && !choice.accounts.some((account) => account.id === current) ? list.accounts.find((account) => account.id === current) : undefined;
  return {
    accounts: outside ? [...choice.accounts, outside] : choice.accounts,
    current,
    choose: (id) => {
      if (id === current) return;
      const params = { id: thread.id, claudeAccountId: id };
      if (queueClaudeAccount) queueClaudeAccount(() => switching.mutateAsync(params));
      else switching.mutate(params);
    },
    ...switchRestriction(thread, separate, switching.isPending),
    error: switching.error?.message,
    clearError: switching.reset,
    outside: outside?.id,
    project: choice.restricted && project ? { id: project.id, name: project.name } : undefined,
    ...(separate && !queueClaudeAccount && thread.agent !== "claude" ? { section: thread.agent } : {}),
  };
}

function switchRestriction(thread: ThreadSummary, separate: boolean, switching: boolean): Pick<PickerAccounts, "blocked" | "canPreviewWhileBlocked"> {
  if (thread.orclingId) return { blocked: "An Orcling keeps its own account." };
  if (separate) return { blocked: KEPT_SEPARATE.conversation };
  return turnRestriction(thread, switching);
}

function turnRestriction(thread: ThreadSummary, switching: boolean): Pick<PickerAccounts, "blocked" | "canPreviewWhileBlocked"> {
  if (thread.activity !== "idle") return { blocked: "Switch accounts when this turn ends.", canPreviewWhileBlocked: true };
  return { blocked: switching ? "Switching accounts…" : undefined };
}

/**
 * A cloud thread's accounts, where its server keeps several: the person's for the thread's agent, the one its settings
 * name checked when it is theirs, else their default. Choosing one changes what the thread's next turns run on, for
 * everyone in it; a teammate's turns run on their own default.
 */
function useCloudThreadAccounts(thread: ThreadSummary | null): PickerAccounts | undefined {
  const hosted = thread?.owner?.brain === "hosted";
  const account = useRpc("account.status", {}, { enabled: hosted }).data;
  const capabilities = useRpc("hosted.capabilities", { threadId: thread?.id ?? "" }, { enabled: hosted, staleTime: 60_000 }).data;
  const update = useRpcMutation("threads.update");
  if (!thread || !hosted || capabilities?.features.agentAccounts?.available !== true) return undefined;
  const restriction = turnRestriction(thread, update.isPending);
  const picker = cloudPicker(
    account,
    { agent: thread.agent, model: thread.model, accountId: thread.cloudAccountId },
    (id) => update.mutate({ id: thread.id, patch: { cloudAccountId: id } }),
    restriction.blocked,
  );
  return picker && { ...picker, ...restriction, error: update.error?.message, clearError: update.reset };
}

/**
 * The person's OpenOrc Cloud accounts for a picker, in their agent's section with each one's cloud usage, the one the
 * settings name checked when it is theirs, else their default. None where the server keeps one sign-in per agent.
 */
export function cloudPicker(account: AccountStatus | undefined, settings: TurnAccountSettings, choose: (id: string) => void, blocked: string | undefined): PickerAccounts | undefined {
  const { agent } = settings;
  const choices = isHarnessId(agent) ? cloudAccountChoices(account, settings) : null;
  if (!choices || !isHarnessId(agent)) return undefined;
  const { current } = choices;
  return {
    accounts: choices.accounts,
    current,
    choose: (id) => {
      if (id !== current) choose(id);
    },
    blocked,
    cloud: true,
    section: agent,
    usage: (id) => ({ provider: agent, cloud: true, cloudAccountId: id }),
    manage: "cloud",
  };
}
