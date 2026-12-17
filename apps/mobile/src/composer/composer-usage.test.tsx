// @vitest-environment jsdom
import type { PlanLimits, RpcMethod } from "@openorc/protocol";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FakeMac } from "../test-fixtures/fake-mac";
import { useComposerUsage } from "./composer-usage";

const mac = vi.hoisted(() => ({ phone: null as FakeMac | null }));
vi.mock("../client", async () => {
  const { fakeMac } = await import("../test-fixtures/fake-mac");
  const account = (id: string, name: string) => ({ id, name, kind: id === "claude-cli" ? "cli" : "managed", enabled: true, createdAt: 1, status: "ready" });
  const limits: PlanLimits[] = [{ id: "claude:claude-cli", provider: "claude", name: "Claude", plan: "Max", status: "available", windows: [], refreshedAt: 1 }];
  mac.phone = fakeMac((method: RpcMethod) => {
    if (method === "providers.limits") return Promise.resolve(limits);
    if (method === "claude.accounts.list") return Promise.resolve({ defaultId: "claude-cli", accounts: [account("claude-cli", "Existing CLI login"), account("work", "Work")] });
    return Promise.reject(new Error(`no ${method}`));
  });
  return mac.phone.module;
});

afterEach(() => {
  cleanup();
  mac.phone!.module.client.queryClient.clear();
});

const thread = (claudeAccountId: string) => ({
  choice: { agent: "claude" as const, model: "claude-opus-5-5", effort: "high" },
  selectModel: () => undefined,
  claudeAccountId,
  claudeAccount: { chosen: claudeAccountId, select: () => undefined },
});

it("measures no account for a thread whose Claude account was removed, never the only one the Mac reads limits for", async () => {
  const kept = renderHook(() => useComposerUsage(thread("claude-cli")), { wrapper: mac.phone!.wrapper });
  await waitFor(() => expect(kept.result.current?.limits.id).toBe("claude:claude-cli"));
  cleanup();
  const removed = renderHook(() => useComposerUsage(thread("gone")), { wrapper: mac.phone!.wrapper });
  await waitFor(() => expect(mac.phone!.module.client.queryClient.isFetching()).toBe(0));
  expect(removed.result.current).toBeNull();
});
