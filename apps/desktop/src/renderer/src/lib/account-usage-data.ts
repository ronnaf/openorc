import { DEFAULT_CLAUDE_ACCOUNT, harnessCatalog, type AllowanceWindow, type ClaudeAccounts, type HarnessAvailability, type HarnessId, type ProviderUsage } from "@openorc/protocol";
import { useRpc, useRpcs } from "./client";

/** `tint`: the color of a Claude account's mark, which tells two accounts apart; the agent's own when unset. */
export type UsageAccount = { provider: HarnessId; claudeAccountId?: string; cloud?: boolean; cloudAccountId?: string; name: string; tint?: string | undefined };
export type UsageAccountReport = UsageAccount & {
  id: string;
  plan: string | null;
  windows: AllowanceWindow[];
  credits: ProviderUsage["credits"];
  context: string;
  status: ProviderUsage["status"] | "loading";
};
export const USAGE_MAX_AGE_MS = 60_000;
const quotaProviders = new Set<HarnessId>(["codex", "claude", "antigravity", "fx"]);

function usageAccountId(account: UsageAccount): string {
  if (account.cloud) return `cloud:${account.provider}:${account.cloudAccountId ?? ""}`;
  return account.provider === "claude" ? `claude:${account.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT}` : account.provider;
}

export function usageParams(account: Pick<UsageAccount, "provider" | "claudeAccountId" | "cloud" | "cloudAccountId">) {
  if (account.cloud) return { provider: account.provider, cloud: true as const, ...(account.cloudAccountId && { cloudAccountId: account.cloudAccountId }) };
  return {
    provider: account.provider,
    ...(account.provider === "claude" ? { claudeAccountId: account.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT } : {}),
    maxAgeMs: USAGE_MAX_AGE_MS,
  };
}

/** The accounts the usage table lists. Each row's logo says its agent, so several Claude accounts go by their own names. */
function listedAccounts(installed: HarnessAvailability[], claude: ClaudeAccounts | undefined): UsageAccount[] {
  const enabled = claude?.accounts.filter((account) => account.enabled) ?? [];
  return installed.flatMap<UsageAccount>(({ id, state }) => {
    if (state === "not_found" || !quotaProviders.has(id)) return [];
    if (id !== "claude") return [{ provider: id, name: harnessCatalog[id].name }];
    return enabled.map((account) => ({ provider: id, claudeAccountId: account.id, name: enabled.length > 1 ? account.name : "Claude", tint: account.color }));
  });
}

const reportedAt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** Read each configured account independently so a slow provider never holds up the rest. */
export function useUsageAccounts({ includeCloud = false, ...kept }: { gcTime?: number; includeCloud?: boolean } = {}) {
  const options = { ...kept, staleTime: USAGE_MAX_AGE_MS };
  const availability = useRpc("agents.availability", {}, options);
  const hasClaude = availability.data?.some(({ id, state }) => id === "claude" && state !== "not_found") ?? false;
  const claude = useRpc("claude.accounts.list", {}, { ...options, enabled: hasClaude });
  const accounts = listedAccounts(availability.data ?? [], claude.data);
  const status = useRpc("account.status", {}, { ...options, enabled: includeCloud });
  if (includeCloud && status.data?.state === "signed-in") {
    for (const signIn of status.data.signIns ?? []) {
      if (signIn.ended || !quotaProviders.has(signIn.agent)) continue;
      const name = signIn.name ?? harnessCatalog[signIn.agent].name;
      accounts.push({ provider: signIn.agent, cloud: true, cloudAccountId: signIn.id, name: `OpenOrc Cloud · ${name}` });
    }
  }
  const reports = useRpcs("providers.usage", accounts.map(usageParams), {
    ...options,
    refetchInterval: ({ state }) => (state.status === "error" || state.data?.status === "error" ? USAGE_MAX_AGE_MS : false),
  });
  return {
    accounts: accounts.map((account, index): UsageAccountReport => {
      const report = reports[index]!;
      return {
        ...account,
        id: usageAccountId(account),
        plan: account.cloud && report.data?.refreshedAt != null ? `Reported ${reportedAt.format(report.data.refreshedAt)}` : (report.data?.plan ?? null),
        windows: report.data?.windows ?? [],
        credits: report.data?.credits ?? [],
        context: report.data?.context ?? "",
        status: usageReadStatus(report),
      };
    }),
    retry: (index: number) => reports[index]?.refetch(),
    pending: availability.isPending || (hasClaude && claude.isPending) || (includeCloud && status.isPending),
    failed: availability.isError || (hasClaude && claude.isError) || (includeCloud && status.isError),
  };
}

export function usageReadStatus(report: { data: ProviderUsage | undefined; isError: boolean; isFetching: boolean }): UsageAccountReport["status"] {
  if (report.isError || report.data?.status === "error") return report.isFetching ? "loading" : "error";
  return report.data?.status ?? "loading";
}
