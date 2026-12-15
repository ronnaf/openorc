import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AllowanceWindow, PlanLimits } from "@openorc/protocol";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const NOW = Date.now();
const limit = (id: string, label: string, used: number, resetsInMinutes: number): AllowanceWindow => ({
  id,
  label,
  usedPercent: used,
  remainingPercent: 100 - used,
  resetsAt: NOW + resetsInMinutes * 60_000,
  observedAt: NOW,
  exhausted: false,
});
const accounts: PlanLimits[] = [
  {
    id: "codex",
    provider: "codex",
    name: "Codex",
    plan: "Pro",
    status: "available",
    refreshedAt: NOW,
    windows: [limit("codex:primary", "5-hour window", 18, 144), limit("codex:secondary", "7-day window", 36, 4000)],
  },
  {
    id: "claude:work",
    provider: "claude",
    name: "Claude · Work",
    plan: "Team",
    status: "available",
    refreshedAt: NOW,
    windows: [limit("five_hour", "5-hour window", 96, 21), limit("seven_day_opus", "7-day window · Opus", 90, 3000), limit("seven_day", "7-day window", 41, 3000)],
  },
  { id: "claude:client", provider: "claude", name: "Claude · Client", plan: null, status: "disconnected", refreshedAt: null, windows: [] },
];
const antigravity: PlanLimits = {
  id: "antigravity",
  provider: "antigravity",
  name: "Antigravity",
  plan: null,
  status: "available",
  refreshedAt: NOW,
  windows: [
    { ...limit("3p-weekly", "Weekly Limit · Claude and GPT models", 90, 3000), group: "Claude and GPT models" },
    { ...limit("gemini-weekly", "Weekly Limit · Gemini Models", 3, 4000), group: "Gemini Models" },
  ],
};

let installed: string[];
let fx: PlanLimits = { id: "fx", provider: "fx", name: "fx", plan: null, status: "available", refreshedAt: NOW, windows: [], credits: [] };
const fxReads: (string | undefined)[] = [];
vi.mock("../lib/client", async (original) => {
  const read = (method: string, params: { provider?: string; claudeAccountId?: string; fxModel?: string }, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    if (method === "threads.get") throw new Error("Account usage must not read the thread");
    if (method === "claude.accounts.list")
      return {
        data: {
          defaultId: "work",
          accounts: [
            { id: "work", name: "Work", enabled: true },
            { id: "client", name: "Client", enabled: true },
          ],
        },
      };
    if (method === "agents.availability") return { data: installed.map((id) => ({ id, state: "ready" })) };
    if (method === "providers.usage") {
      if (params.provider === "fx") {
        fxReads.push(params.fxModel);
        return { data: { ...fx, context: params.fxModel?.startsWith("codex/") ? "Codex subscription via fx" : "Vercel AI Gateway" } };
      }
      if (params.provider === "opencode") return { data: { windows: [] } };
      if (params.provider === "antigravity") return { data: antigravity };
      return { data: params.provider === "codex" ? accounts[0] : accounts.find((account) => account.id === `claude:${params.claudeAccountId}`) };
    }
    if (method === "runs.listForThread") throw new Error("Account usage must not fetch conversation history");
    return { data: undefined };
  };
  return { ...(await original<object>()), useRpc: read, useRpcs: (method: string, params: { provider?: string; claudeAccountId?: string }[]) => params.map((input) => read(method, input)) };
});
vi.mock("../lib/browser-preview", () => ({ CoversPreview: () => null }));

import { useRouter } from "../lib/router";
vi.mock("./SidebarAccount", () => ({ SidebarAccount: () => null }));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdate: () => null }));
import { SidebarFooter } from "./SidebarFooter";
import { AccountUsage } from "./AccountUsage";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  installed = ["codex", "claude"];
  fxReads.length = 0;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps account order and the lowest weekly allowance independent of navigation", async () => {
  useRouter.setState({ route: { view: "thread", threadId: "notes" } });
  render(<SidebarFooter />);
  const button = screen.getByRole("button", { name: "Work: 59% left this week" });
  expect(button.querySelector("circle[stroke-dasharray]")?.getAttribute("stroke-dasharray")).toBe("59 100");
  fireEvent.click(button);
  const table = await screen.findByRole("table");
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getByRole("rowheader").textContent)).toEqual(["CodexPro", "WorkTeam", "Client"]);
  expect(table.querySelector("[aria-current], [data-current]")).toBeNull();
  expect(screen.queryByText("Current")).toBeNull();
  expect(
    rows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.querySelector(".usage-table-value")?.textContent ?? cell.textContent),
    ),
  ).toEqual([["82% left", "64% left"], ["4% left", "59% left"], ["Not signed in"]]);
  expect(rows[1]!.querySelector('[data-tone="low"]')?.textContent).toContain("Resets in 21m");
  expect(rows[1]!.querySelectorAll(".usage-bar > span")[1]?.getAttribute("style")).toContain("59%");
  expect(screen.queryByText(/This conversation/)).toBeNull();
  const content = table.textContent;
  for (const route of [{ view: "thread", threadId: "other" }, { view: "settings" }, { view: "newthread" }] as const) {
    act(() => useRouter.getState().navigate(route));
    expect(screen.getByRole("button", { name: "Work: 59% left this week" })).toBe(button);
    expect(screen.getByRole("table").textContent).toBe(content);
  }
});

it("still opens account usage when no weekly reading exists", async () => {
  installed = [];
  render(<AccountUsage />);
  const button = screen.getByRole("button", { name: "Account usage" });
  expect(button.querySelector("[stroke-dasharray]")).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByText("No limits reported")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Usage in Settings" })).toBeTruthy();
});

it("measures Gemini for Antigravity and shows both model pools without implying a missing five-hour quota", async () => {
  installed = ["antigravity"];
  useRouter.setState({ route: { view: "thread", threadId: "notes" } });
  render(<AccountUsage />);
  fireEvent.click(screen.getByRole("button", { name: "Antigravity: 97% left this week" }));
  const table = await screen.findByRole("table");
  const gemini = within(table).getByRole("row", { name: /Antigravity Gemini Models/ });
  const other = within(table).getByRole("row", { name: /Antigravity Claude and GPT models/ });
  expect(within(gemini).getByText("97% left")).toBeTruthy();
  expect(within(gemini).getByText("Not reported")).toBeTruthy();
  expect(within(other).getByText("10% left")).toBeTruthy();
});

it("shows the configured fx budget and balance without a thread model or invented weekly share", async () => {
  installed = ["fx"];
  fx = { ...fx, windows: [limit("gateway:budget", "Monthly budget", 25, 10000)], credits: [{ label: "AI Gateway balance", balance: "12.50", unlimited: false, currency: "USD" }] };
  render(<AccountUsage />);
  fireEvent.click(screen.getByRole("button", { name: "Account usage" }));
  const details = await screen.findByRole("row", { name: /^fx/ });
  expect(within(details).getByText("Monthly budget")).toBeTruthy();
  expect(within(details).getByText("75% left")).toBeTruthy();
  expect(within(details).getByText("$12.50")).toBeTruthy();
  expect(fxReads).toEqual([undefined]);
});
