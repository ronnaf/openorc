// @vitest-environment jsdom
import type { RpcMethod } from "@openorc/protocol";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FakeMac } from "../test-fixtures/fake-mac";
import { useClaudeAccountChoice } from "./claude-account";

const mac = vi.hoisted(() => ({ phone: null as FakeMac | null }));
vi.mock("../client", async () => {
  const { fakeMac } = await import("../test-fixtures/fake-mac");
  mac.phone = fakeMac((method: RpcMethod) =>
    method === "claude.accounts.list"
      ? Promise.resolve({ defaultId: "claude-cli", accounts: [{ id: "claude-cli", name: "Existing CLI login", kind: "cli", enabled: true, createdAt: 1, status: "ready" }] })
      : Promise.reject(new Error(`no ${method}`)),
  );
  return mac.phone.module;
});

afterEach(() => {
  cleanup();
  mac.phone!.module.client.queryClient.clear();
});

const on = (chosen: string) => ({ choice: null, selectModel: () => undefined, claudeAccount: { chosen, select: () => undefined } });

it("offers a thread whose Claude account was removed the one account left, and offers nothing to a thread already on it", async () => {
  const removed = renderHook(() => useClaudeAccountChoice(on("gone")), { wrapper: mac.phone!.wrapper });
  await waitFor(() => expect(removed.result.current?.accounts.map((account) => account.id)).toEqual(["claude-cli"]));
  expect(removed.result.current?.id).toBe("gone");
  cleanup();
  const kept = renderHook(() => useClaudeAccountChoice(on("claude-cli")), { wrapper: mac.phone!.wrapper });
  await waitFor(() => expect(mac.phone!.module.client.queryClient.isFetching()).toBe(0));
  expect(kept.result.current).toBeNull();
});
