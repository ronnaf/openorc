import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProviderUsage } from "@openorc/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRouter } from "../lib/router";
import { AccountUsage } from "./AccountUsage";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../lib/rpc", () => ({ core: { call: mocks.call, onReady: () => {}, onPush: () => () => {} } }));
vi.mock("../lib/browser-preview", () => ({ CoversPreview: () => null }));

const now = Date.now();
const codex: ProviderUsage = {
  provider: "codex",
  status: "available",
  context: "Example account",
  source: "Codex",
  plan: "Pro",
  checkedAt: now,
  refreshedAt: now,
  message: null,
  windows: [{ id: "codex:secondary", label: "7-day window", usedPercent: 36, remainingPercent: 64, resetsAt: now + 86_400_000, observedAt: now, exhausted: false }],
  credits: [],
  accountUrl: "https://chatgpt.com",
  localRuns: 1,
};
let client: QueryClient;
let readUsage: (provider: string, accountId?: string) => Promise<ProviderUsage>;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  useRouter.setState({ route: { view: "newthread" } });
  readUsage = async () => codex;
  mocks.call.mockImplementation(async (method, params) => {
    if (method === "providers.usage") return readUsage(params.provider, params.claudeAccountId);
    if (method === "claude.accounts.list")
      return {
        defaultId: "work",
        accounts: [
          { id: "work", name: "Work", enabled: true },
          { id: "client", name: "Client", enabled: true },
        ],
      };
    if (method === "agents.availability") return ["codex", "claude"].map((id) => ({ id, state: "ready" }));
    return {};
  });
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  return render(
    <QueryClientProvider client={client}>
      <AccountUsage />
    </QueryClientProvider>,
  );
}

it("keeps Codex usage open through a failed read and retries the weekly allowance on a new thread", async () => {
  const first = Promise.withResolvers<ProviderUsage>();
  const retry = Promise.withResolvers<ProviderUsage>();
  const readCodex = vi.fn<() => Promise<ProviderUsage>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
  readUsage = (provider) => (provider === "codex" ? readCodex() : Promise.resolve({ ...codex, provider: "claude" }));
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Account usage" }));
  expect(within(await screen.findByRole("row", { name: /Codex/ })).getByText("Reading usage")).toBeTruthy();

  await act(async () => first.resolve({ ...codex, status: "error", windows: [], refreshedAt: null }));
  const row = await screen.findByRole("row", { name: /Codex/ });
  expect(within(row).getByText("Couldn’t read usage")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Work: 64% left this week" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry Codex usage" }));
  await waitFor(() => expect(within(row).getByText("Reading usage")).toBeTruthy());

  await act(async () => retry.resolve({ ...codex, windows: [{ ...codex.windows[0]!, id: "codex:primary" }] }));
  expect(await screen.findByRole("button", { name: "Codex: 64% left this week" })).toBeTruthy();
  const cells = within(row).getAllByRole("cell");
  expect(cells).toHaveLength(2);
  expect(within(cells[0]!).getByText("5 hours")).toBeTruthy();
  expect(within(cells[0]!).getByText("Not reported")).toBeTruthy();
  expect(within(cells[1]!).getByText("64% left")).toBeTruthy();
  expect(readCodex).toHaveBeenCalledTimes(2);
});

it("says a Claude account is being read, then that it could not be, and reads it again on Retry", async () => {
  const first = Promise.withResolvers<ProviderUsage>();
  const readClaude = vi
    .fn<() => Promise<ProviderUsage>>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ ...codex, provider: "claude" });
  readUsage = (provider, accountId) => (provider === "claude" && accountId === "work" ? readClaude() : Promise.resolve(codex));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  expect(within(await screen.findByRole("row", { name: /Work/ })).getByText("Reading usage")).toBeTruthy();
  await act(async () => first.resolve({ ...codex, provider: "claude", status: "error", windows: [], refreshedAt: null }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry Work usage" }));
  expect(await screen.findByRole("row", { name: /Work.*64% left/ })).toBeTruthy();
  expect(readClaude).toHaveBeenCalledTimes(2);
});

it("marks the last weekly reading out of date when a refresh loses its connection", async () => {
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  const row = await screen.findByRole("row", { name: /Codex/ });
  readUsage = async () => {
    throw new Error("Offline");
  };
  await act(async () => client.refetchQueries({ queryKey: ["providers.usage", { provider: "codex" }] }));
  expect(await screen.findByRole("button", { name: "Retry Codex usage" })).toBeTruthy();
  expect(within(row).getByText("64% left")).toBeTruthy();
  expect(within(row).getByText("Out of date")).toBeTruthy();
});

it("recovers from a transient Codex error while the sidebar stays open", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const read = vi
      .fn<typeof readUsage>()
      .mockResolvedValueOnce({ ...codex, status: "error", windows: [], refreshedAt: null })
      .mockResolvedValue(codex);
    readUsage = (provider) => (provider === "codex" ? read(provider) : Promise.resolve({ ...codex, windows: [] }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Account usage" }));
    await screen.findByRole("button", { name: "Retry Codex usage" });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await screen.findByRole("button", { name: "Codex: 64% left this week" });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("shows the first available report immediately and fills each other account without waiting for the slowest", async () => {
  let finishWork!: (report: ProviderUsage) => void;
  const work = new Promise<ProviderUsage>((resolve) => {
    finishWork = resolve;
  });
  const pending = new Promise<ProviderUsage>(() => {});
  readUsage = async (provider, id) => {
    if (provider === "codex") return codex;
    return id === "work" ? work : pending;
  };
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  const row = await screen.findByRole("row", { name: /Codex/ }, { timeout: 200 });
  expect(within(row).getByText("64% left")).toBeTruthy();
  expect(within(await screen.findByRole("row", { name: /Work/ })).getByText("Reading usage")).toBeTruthy();
  await act(async () => finishWork({ ...codex, provider: "claude", claudeAccountId: "work", windows: [{ ...codex.windows[0]!, remainingPercent: 41, usedPercent: 59 }] }));
  expect(within(await screen.findByRole("row", { name: /Work/ })).getByText("41% left")).toBeTruthy();
  expect(within(screen.getByRole("row", { name: /Client/ })).getByText("Reading usage")).toBeTruthy();
  expect(mocks.call.mock.calls.filter(([method, params]) => method === "providers.usage" && params.provider === "codex")).toHaveLength(1);
});

it("shows discovery progress without guessing an account", async () => {
  mocks.call.mockImplementation(() => new Promise(() => {}));
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Account usage" }));
  expect(await screen.findByText("Reading usage")).toBeTruthy();
  expect(mocks.call.mock.calls.some(([method]) => method === "providers.usage")).toBe(false);
});

it("reopens from the shared cache without another provider read", async () => {
  const rendered = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  await screen.findByRole("row", { name: /Client.*64%/ });
  const calls = mocks.call.mock.calls.filter(([method]) => method === "providers.usage");
  expect(calls).toHaveLength(3);
  expect(calls.every(([, params]) => params.maxAgeMs === 60_000)).toBe(true);
  rendered.unmount();
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Codex: 64% left this week" }));
  expect(within(await screen.findByRole("row", { name: /Client/ }, { timeout: 200 })).getByText("64% left")).toBeTruthy();
  expect(mocks.call.mock.calls.filter(([method]) => method === "providers.usage")).toHaveLength(3);
});

it("keeps successful rows visible when one account fails", async () => {
  readUsage = async (provider) => {
    if (provider === "claude") throw new Error("Offline");
    return codex;
  };
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  await waitFor(() => expect(within(screen.getByRole("row", { name: /Work/ })).getByText("Couldn’t read usage")).toBeTruthy());
  expect(within(screen.getByRole("row", { name: /Codex/ })).getByText("64% left")).toBeTruthy();
});

it("moves the ring to a newly reported lower allowance without reordering rows", async () => {
  const pending = Promise.withResolvers<ProviderUsage>();
  readUsage = (provider) => (provider === "codex" ? Promise.resolve(codex) : pending.promise);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  await act(async () => pending.resolve({ ...codex, windows: [{ ...codex.windows[0]!, remainingPercent: 0, usedPercent: 100 }] }));
  const button = await screen.findByRole("button", { name: "Work: 0% left this week" });
  expect(button.hasAttribute("data-low")).toBe(true);
  expect(screen.getAllByRole("rowheader")[0]?.textContent).toContain("Codex");
});

it("omits disabled accounts and uninstalled providers without requesting their usage", async () => {
  mocks.call.mockImplementation(async (method) => {
    if (method === "providers.usage") return codex;
    if (method === "agents.availability")
      return [
        { id: "codex", state: "ready" },
        { id: "claude", state: "ready" },
        { id: "antigravity", state: "not_found" },
      ];
    if (method === "claude.accounts.list")
      return {
        defaultId: "work",
        accounts: [
          { id: "work", name: "Work", enabled: true },
          { id: "disabled", name: "Disabled account", enabled: false },
        ],
      };
    return {};
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Codex: 64% left this week" }));
  await screen.findByRole("row", { name: /Claude.*64% left/ });
  expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(3);
  const reads = mocks.call.mock.calls.filter(([method]) => method === "providers.usage").map(([, params]) => [params.provider, params.claudeAccountId]);
  expect(reads).toEqual([
    ["codex", undefined],
    ["claude", "work"],
  ]);
});
