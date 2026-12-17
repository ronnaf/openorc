import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClaudeAccountConnection, Project, ProviderUsage, ThreadSummary } from "@openorc/protocol";
import { queryClient, useRpc } from "../lib/client";
import { core } from "../lib/rpc";
import { useThreadAccounts } from "../lib/use-thread-accounts";
import { PickerAccountRows, useRailAccounts } from "./ModelPickerAccounts";
import { ModelPickerRail } from "./ModelPickerRail";

const host = vi.hoisted(() => ({ accounts: [] as ClaudeAccountConnection[], usage: {} as Record<string, Promise<unknown>>, separate: false }));
vi.mock("../lib/rpc", () => ({
  core: {
    delivery: "all",
    setFrameInterest: () => {},
    onPush: () => () => {},
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "claude.accounts.list") return { defaultId: "work", accounts: host.accounts };
      if (method === "app.settings.get") return { claudeAccountsSeparate: host.separate };
      if (method === "providers.usage") return host.usage[String(params["claudeAccountId"])] ?? new Promise(() => {});
      return {};
    }),
  },
}));

const account = (id: string, name: string, status: ClaudeAccountConnection["status"] = "ready"): ClaudeAccountConnection => ({
  id,
  name,
  kind: "managed",
  enabled: status !== "disabled",
  createdAt: 1,
  status,
  email: null,
  organization: null,
  message: null,
});
const usage = (session: number, week: number): ProviderUsage =>
  ({
    status: "available",
    windows: [
      { id: "five_hour", label: "5-hour", usedPercent: 100 - session, remainingPercent: null },
      { id: "seven_day", label: "Weekly", usedPercent: 100 - week, remainingPercent: null },
    ],
  }) as unknown as ProviderUsage;
const project = (accounts?: string[]) =>
  ({
    id: "p1",
    name: "block8-workspace",
    settings: {
      setupScript: null,
      worktreeInclude: [],
      branchPrefix: "openorc",
      detectedConfigs: [],
      claudeAccounts: accounts ? { only: true, accountIds: accounts, defaultId: accounts[0], autoSwitch: false } : null,
    },
  }) as Pick<Project, "id" | "name" | "settings">;

function Rows({ thread, inProject }: { thread: Partial<ThreadSummary>; inProject?: Pick<Project, "id" | "name" | "settings"> }) {
  const shown = { id: "thread", agent: "claude", activity: "idle", claudeAccountId: "work", ...thread } as ThreadSummary;
  const accounts = useThreadAccounts(shown, inProject ?? project());
  const rail = useRailAccounts(accounts, false);
  if (!accounts) return null;
  return (
    <>
      <ModelPickerRail section={shown.agent as "claude"} onSectionChange={() => {}} enabled={[shown.agent as "claude"]} orclings={false} system={undefined} fast={null} accounts={rail} />
      <PickerAccountRows section={shown.agent} searching={false} accounts={accounts} moveRowFocus={() => {}} />
    </>
  );
}
/** Says once the settings have reached the screen, so a test can tell rows that never show from rows not shown yet. */
function SettingsLoaded() {
  return useRpc("app.settings.get", {}).data ? <span>Settings loaded</span> : null;
}
const show = (thread: Partial<ThreadSummary> = {}, inProject?: Pick<Project, "id" | "name" | "settings">) =>
  render(
    <QueryClientProvider client={queryClient}>
      <Rows thread={thread} inProject={inProject} />
      <SettingsLoaded />
    </QueryClientProvider>,
  );
const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
/** An account's own mark in the picker's rail. */
const mark = (name: string) => screen.getByRole("button", { name: `Claude · ${name}` });
const head = () => screen.getByRole("group", { name: "Claude account" });
const switches = () => vi.mocked(core.call).mock.calls.filter(([method]) => method === "threads.switchClaudeAccount");

beforeEach(() => {
  host.accounts = [account("work", "Work"), account("personal", "Personal"), account("old", "Old", "signed_out")];
  host.usage = {};
  host.separate = false;
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.mocked(core.call).mockClear();
});

it("gives each account its own mark in the rail, with what it has left as each read lands, and heads the models with the one in use", async () => {
  let answer = (_: unknown) => {};
  host.accounts = [account("work", "Work"), { ...account("personal", "Personal"), color: "#5b8fea" }, account("old", "Old", "signed_out")];
  host.usage = { work: Promise.resolve(usage(64, 80)), personal: new Promise((resolve) => (answer = resolve)) };
  show();
  await waitFor(() => expect(within(head()).getByText("64% left in 5 hours · 80% this week")).toBeTruthy());
  expect(within(head()).getByText("Work")).toBeTruthy();
  expect(mark("Work").getAttribute("aria-pressed")).toBe("true");
  expect(mark("Work").dataset["tip"]).toBe("Work · 64% left in 5 hours · 80% left this week");
  // Each mark wears its account's color; one with none wears Claude's own.
  expect(mark("Personal").querySelector("[data-tint]")?.getAttribute("data-tint")).toBe("#5b8fea");
  expect(mark("Work").querySelector("[data-tint]")).toBeNull();
  expect(mark("Personal").dataset["tip"]).toBe("Personal · Checking usage");
  await act(async () => answer(usage(10, 30)));
  await waitFor(() => expect(mark("Personal").dataset["tip"]).toBe("Personal · 10% left in 5 hours · 30% left this week"));
  // No list of accounts stands over the models any more.
  expect(screen.queryByRole("button", { name: /^Personal/ })).toBeNull();
  const reads = vi
    .mocked(core.call)
    .mock.calls.filter(([method]) => method === "providers.usage")
    .map(([, params]) => params);
  expect(reads).toContainEqual({ provider: "claude", claudeAccountId: "personal", maxAgeMs: 300_000 });
});

it("switches the conversation to the account whose mark is pressed; one that can't run keeps its mark with its reason", async () => {
  show();
  await screen.findByRole("group", { name: "Claude account" });
  expect(mark("Old").hasAttribute("disabled")).toBe(true);
  expect(mark("Old").dataset["tip"]).toBe("Old · Signed out");
  await act(async () => void fireEvent.click(mark("Personal")));
  expect(switches()).toEqual([["threads.switchClaudeAccount", { id: "thread", claudeAccountId: "personal" }]]);
  // The one in use is pressed again without moving anything.
  await act(async () => void fireEvent.click(mark("Work")));
  expect(switches()).toHaveLength(1);
});

it("waits for the turn to end, and leaves an Orcling on its own account", async () => {
  show({ activity: "running" });
  expect((await screen.findByRole("status")).textContent).toBe("Switch accounts when this turn ends.");
  expect(mark("Personal").hasAttribute("disabled")).toBe(true);
  expect(mark("Personal").dataset["tip"]).toBe("Personal · Switch accounts when this turn ends.");
  cleanup();
  show({ orclingId: "orcling" });
  expect((await screen.findByRole("status")).textContent).toBe("An Orcling keeps its own account.");
});

it("moves no conversation to another account while accounts are kept separate", async () => {
  host.separate = true;
  show();
  expect((await screen.findByRole("status")).textContent).toBe("Accounts are kept separate, so this conversation stays on its account.");
  expect(mark("Personal").hasAttribute("disabled")).toBe(true);
});

it("shows another agent's thread the Claude account its work belongs to only while accounts are kept separate", async () => {
  show({ agent: "codex", claudeAccountId: "personal" });
  await screen.findByText("Settings loaded");
  expect(screen.queryByRole("button", { name: /^Personal/ })).toBeNull();
  // The accounts are read only for a thread that shows them.
  expect(vi.mocked(core.call).mock.calls.filter(([method]) => method === "claude.accounts.list")).toEqual([]);
  cleanup();
  queryClient.clear();
  host.separate = true;
  show({ agent: "codex", claudeAccountId: "personal" });
  await waitFor(() => expect(row("Personal").getAttribute("aria-pressed")).toBe("true"));
  expect(row("Work").hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Accounts are kept separate, so this conversation stays on its account.");
  // Under another agent's models, "Account" alone would read as that agent's.
  expect(within(screen.getByRole("group", { name: "Claude account" })).getByText("Claude account")).toBeTruthy();
});

it("offers only the accounts a project uses, keeps the thread's own apart, and opens the project's accounts", async () => {
  const { useRouter } = await import("../lib/router");
  host.accounts = [account("work", "Work"), account("personal", "Personal"), account("client", "Client")];
  show({}, project(["personal", "client"]));
  const group = await screen.findByRole("group", { name: "Claude account" });
  // The thread's own account, which the project stopped using, heads the models and says so.
  expect(within(group).getByText("Work")).toBeTruthy();
  expect(within(group).getByText("Not in this project")).toBeTruthy();
  expect([mark("Personal"), mark("Client"), mark("Work")].map((each) => each.getAttribute("aria-pressed"))).toEqual(["false", "false", "true"]);
  fireEvent.click(screen.getByRole("button", { name: "block8-workspace’s accounts" }));
  expect(useRouter.getState().route).toEqual({ view: "project", projectId: "p1" });
  fireEvent.click(within(group).getByRole("button", { name: "Manage accounts" }));
  expect(useRouter.getState().route).toEqual({ view: "settings", section: "connections" });
});

it("offers a conversation whose account was removed the accounts left as rows over the models, none checked, and moves it to the one chosen", async () => {
  show({ claudeAccountId: "gone" });
  const group = await screen.findByRole("group", { name: "Claude account" });
  expect(within(group).queryAllByRole("button", { pressed: true })).toEqual([]);
  expect(screen.queryByRole("button", { name: "Claude · Work" })).toBeNull();
  await act(async () => void fireEvent.click(row("Personal")));
  expect(switches()).toEqual([["threads.switchClaudeAccount", { id: "thread", claudeAccountId: "personal" }]]);
});
