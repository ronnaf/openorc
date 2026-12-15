import { defaultOrclingLook, type ModelOption, type Orcling, type SystemInfo, type ThreadSummary } from "@openorc/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConversationSettings } from "../lib/client";
import { useThreadAccounts } from "../lib/use-thread-accounts";
import { ComposerModelPicker, defaultChoice, ModelPicker, type ModelChoice } from "./ModelPicker";

const mocks = vi.hoisted(() => ({ call: vi.fn(), navigate: vi.fn() }));
vi.mock("../lib/rpc", () => ({ core: { call: mocks.call, onReady: () => {}, onPush: () => () => {} } }));
vi.mock("../lib/router", () => ({ useRouter: { getState: () => ({ navigate: mocks.navigate }) } }));
vi.mock("./EffortGalaxy", () => ({ EffortGalaxy: () => <span data-testid="effort-galaxy" /> }));
vi.mock("./FastModeRocket", () => ({ FastModeRocket: () => <span data-testid="fast-mode-rocket" /> }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const info: SystemInfo = {
  dataDir: "/data",
  harnesses: [
    { id: "codex", state: "ready", path: "/bin/codex", version: "1", revision: 0 },
    { id: "claude", state: "sign_in", path: "/bin/claude", version: "1", revision: 0 },
    { id: "opencode", state: "ready", path: "/bin/opencode", version: "1", revision: 0 },
    { id: "omp", state: "not_found", path: null, version: null, revision: 0 },
    { id: "cursor", state: "not_found", path: null, version: null, revision: 0 },
    { id: "pi", state: "not_found", path: null, version: null, revision: 0 },
    { id: "antigravity", state: "not_found", path: null, version: null, revision: 0 },
    { id: "fx", state: "not_found", path: null, version: null, revision: 0 },
  ],
  gh: { installed: false, path: null },
};
const models: ModelOption[] = [
  { id: "gpt", label: "GPT", agent: "codex", isDefault: true, efforts: ["low", "high"], defaultEffort: "low", provider: { id: "codex", label: "ChatGPT account" } },
  { id: "sonnet", label: "Sonnet", agent: "claude", isDefault: true, efforts: [], defaultEffort: null, provider: { id: "claude", label: "Claude account" } },
  { id: "opencode/big", label: "Big", agent: "opencode", isDefault: true, efforts: [], defaultEffort: null, provider: { id: "opencode", label: "opencode" } },
  { id: "openrouter/acme/fast", label: "Acme Fast", agent: "opencode", isDefault: false, efforts: [], defaultEffort: null, provider: { id: "openrouter", label: "openrouter" } },
];

const rows = () =>
  screen
    .queryAllByRole("button")
    .filter((row) => row.hasAttribute("data-picker-row"))
    .map((row) => row.textContent);

describe("ModelPicker", () => {
  it("offers only the harnesses allowed by the calling feature", async () => {
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models, providers: [] } : info));
    const onChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker value={{ agent: "opencode", model: "opencode/big", effort: null }} onChange={onChange} limits={{ harnesses: ["codex"], fast: false }} showEffort={false} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Choose a model" }));
    expect(await screen.findByRole("button", { name: "Codex" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "OpenCode" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Claude Code/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "GPT default" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ agent: "codex", model: "gpt" }));
  });

  it("offers a turn on OpenOrc Cloud every agent it runs, whatever this Mac is signed in to", async () => {
    const answers: Record<string, unknown> = { "cloudModels.catalog": { models, providers: [] }, "agents.modelCatalog": { models: [], providers: [] } };
    mocks.call.mockImplementation(async (method: string) => answers[method] ?? info);
    const onChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker
          value={{ agent: "claude", model: "sonnet", effort: null }}
          onChange={onChange}
          limits={{ harnesses: ["claude", "codex"], fast: false, cloud: true }}
          ariaLabel="Reviewer"
          showEffort={false}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Reviewer" }));
    const sonnet = await screen.findByRole("button", { name: /^Sonnet/ });
    expect((sonnet as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Sign in to Claude Code/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Add providers/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ agent: "codex", model: "gpt" }));
  });

  it.each([false, true])("selects OpenCode variants and resets to Default in both picker layouts (composer=%s)", async (composer) => {
    const model: ModelOption = { ...models[2]!, efforts: ["low", "high", "deep-analysis", "default"], defaultEffort: "default" };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: [model], providers: [] } : info));
    const changed = vi.fn();
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "opencode", model: model.id, effort: null });
      const onChange = (next: ModelChoice) => {
        changed(next);
        setChoice(next);
      };
      return composer ? <ComposerModelPicker value={choice} onChange={onChange} /> : <ModelPicker value={choice} onChange={onChange} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: composer ? "Reasoning effort" : "Big" }));
    expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();
    expect(screen.queryByTestId("effort-galaxy")).toBeNull();
    if (composer) {
      expect(screen.getByRole("button", { name: "Default", pressed: true })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Deep-analysis" }));
      fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    } else {
      const selector = await screen.findByRole("combobox", { name: "Reasoning effort" });
      expect((selector as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("Default");
      fireEvent.change(selector, { target: { value: "2" } });
    }
    expect(changed).toHaveBeenLastCalledWith({ agent: "opencode", model: model.id, effort: "deep-analysis" });
    fireEvent.click(screen.getByRole("button", { name: "Reset effort to model default" }));
    expect(changed).toHaveBeenLastCalledWith({ agent: "opencode", model: model.id, effort: "default" });
  });

  it.each([false, true])("leaves Fast out where the model cannot run it, unless a saved request needs turning off (composer=%s)", async (composer) => {
    const model: ModelOption = { ...models[0]!, fastMode: { supported: false, reason: "Usage credits are off for this account." } };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: [model], providers: [] } : info));
    async function open(fastMode: boolean) {
      const value: ModelChoice = { agent: "codex", model: "gpt", effort: "low", fastMode };
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          {composer ? <ComposerModelPicker value={value} onChange={() => {}} /> : <ModelPicker value={value} onChange={() => {}} />}
        </QueryClientProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: composer ? "Reasoning effort" : /^GPT Low/ }));
      await screen.findByRole(composer ? "group" : "slider", { name: composer ? "Effort levels" : "Reasoning effort" });
    }
    await open(false);
    expect(screen.queryByRole(composer ? "switch" : "button", { name: "Fast mode" })).toBeNull();
    expect(screen.queryByText(/Usage credits are off/)).toBeNull();
    cleanup();
    await open(true);
    const fast = screen.getByRole(composer ? "switch" : "button", { name: "Fast mode" });
    expect(fast.closest("[data-blocked]")?.getAttribute("data-blocked")).toBe("true");
    expect((fast as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows no effort row for a model with no effort to choose", async () => {
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models, providers: [] } : info));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ModelPicker value={{ agent: "opencode", model: "opencode/big", effort: null }} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Big" }));
    await screen.findByRole("button", { name: "Big" });
    expect(screen.queryByText("Reasoning effort")).toBeNull();
    expect(screen.queryByText(/effort options/)).toBeNull();
  });

  it("offers Ultracode with its explanation in the effort menu", async () => {
    const opus: ModelOption = { id: "claude-opus-5", agent: "claude", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "medium", isDefault: true };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: [opus], providers: [] } : info));
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "claude", model: opus.id, effort: "max" });
      return <ComposerModelPicker value={choice} onChange={setChoice} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    const chip = await screen.findByRole("button", { name: "Reasoning effort" });
    fireEvent.click(chip);
    const ultra = screen.getByRole("button", { name: "Ultracode" });
    expect(ultra.dataset["tip"]).toBe("Extra high + workflows");
    fireEvent.keyDown(screen.getByRole("button", { name: "Max" }), { key: "End" });
    expect(document.activeElement).toBe(ultra);
    fireEvent.click(ultra);
    expect(chip.textContent).toBe("Ultracode");
  });
  it("shows only the current effort word beside the model, one gap from it, and follows a change", async () => {
    const opus: ModelOption = { id: "claude-opus-5", agent: "claude", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "medium", isDefault: true };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: [opus], providers: [] } : info));
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "claude", model: opus.id, effort: "low" });
      return <ComposerModelPicker value={choice} onChange={setChoice} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    const trigger = await screen.findByRole("button", { name: "Reasoning effort" });
    const effort = () => trigger.querySelector(".composer-model-effort")?.textContent;
    await waitFor(() => expect(effort()).toBe("Low"));
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Extra high" }));
    expect(effort()).toBe("Extra high");
    expect(trigger.querySelectorAll(".composer-model-effort *")).toHaveLength(0);
  });
  it("separates the composer menus and carries only compatible effort to the next model", async () => {
    const gpt: ModelOption = { ...models[0]!, fastMode: { supported: true } };
    const plus: ModelOption = { ...gpt, id: "gpt-plus", label: "GPT Plus", defaultEffort: "high", isDefault: false };
    const catalog = [gpt, plus, { ...plus, id: "gpt-deep", label: "GPT Deep", efforts: ["medium", "high"] }];
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: catalog, providers: [] } : info));
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "codex", model: "gpt", effort: "low" });
      return <ComposerModelPicker value={choice} onChange={setChoice} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    const model = await screen.findByRole("button", { name: "Choose model" });
    fireEvent.click(model);
    expect(screen.getByRole("dialog", { name: "Choose a model" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Fast mode" })).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    const search = screen.getByRole("textbox", { name: "Search models" });
    expect(document.activeElement).not.toBe(search);
    await waitFor(() => expect((screen.getByRole("button", { name: /GPT default/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /GPT default/ }));
    fireEvent.click(screen.getByRole("button", { name: "GPT Plus" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Reasoning effort" }).textContent).toBe("Low");
    fireEvent.click(model);
    expect(screen.getByRole("button", { name: "GPT Plus", pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "GPT Deep" }));
    expect(screen.getByRole("button", { name: "Reasoning effort" }).textContent).toBe("High");
  });
  it("keeps Fast independent of the named effort choices", async () => {
    const astra: ModelOption = {
      id: "gpt-6-astra",
      agent: "codex",
      label: "Astra",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "medium",
      isDefault: true,
      fastMode: { supported: true },
    };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: [astra], providers: [] } : info));
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "codex", model: astra.id, effort: "medium" });
      return <ComposerModelPicker value={choice} onChange={setChoice} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    const chip = await screen.findByRole("button", { name: "Reasoning effort" });
    fireEvent.click(chip);
    const fast = screen.getByRole("switch", { name: "Fast mode" });
    fireEvent.click(fast);
    expect(chip.querySelector(".composer-fast-indicator")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ultra" }));
    expect(chip.textContent).toBe("Ultra");
    fireEvent.click(chip);
    expect(screen.getByRole("switch", { name: "Fast mode", checked: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset effort to model default" }));
    expect(chip.textContent).toBe("Medium");
    expect(chip.querySelector(".composer-fast-indicator")).toBeTruthy();
  });
  it("uses one provider panel, scopes search to the selected provider, and closes after selection", async () => {
    const onChange = vi.fn();
    mocks.call.mockImplementation(async (method: string) => {
      if (method === "agents.modelCatalog" || method === "agents.models.refresh") return { models, providers: [] };
      if (method === "system.info") return info;
      throw new Error(method);
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker value={{ agent: "codex", model: "gpt", effort: "low" }} onChange={onChange} />
      </QueryClientProvider>,
    );
    const trigger = await screen.findByRole("button", { name: /GPT/ });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Model and effort" })).toBeTruthy();
    expect(document.querySelectorAll(".menu-popup")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Codex" }).getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual(["GPTdefault"]);

    fireEvent.click(await screen.findByRole("button", { name: "Claude Code · Sign in" }));
    expect((screen.getByRole("button", { name: /Sonnet/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "OpenCode" }));
    expect(rows()).toEqual(["Bigdefault", "Acme Fast"]);
    const search = screen.getByLabelText("Search models");
    fireEvent.change(search, { target: { value: "nothing here" } });
    expect(await screen.findByText("No models match.")).toBeTruthy();
    fireEvent.change(search, { target: { value: "big" } });
    expect(rows()).toEqual(["Bigopencodedefault"]);
    fireEvent.change(search, { target: { value: "acme" } });
    expect(rows()).toEqual(["Acme Fastopenrouter"]);
    fireEvent.click(screen.getByRole("button", { name: /Acme Fast/ }));
    expect(onChange).toHaveBeenCalledWith({ agent: "opencode", model: "openrouter/acme/fast", effort: null, fastMode: false });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("compares both Claude accounts from a Codex thread and saves the chosen provider before switching accounts", async () => {
    const thread = { id: "thread", agent: "codex", model: "gpt", activity: "idle", claudeAccountId: "mine", mode: "act", permissionMode: "trusted" } as ThreadSummary;
    const signedIn = { ...info, harnesses: info.harnesses.map((row) => ({ ...row, state: "ready" })) };
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    mocks.call.mockImplementation(async (method, params) => {
      if (method === "agents.modelCatalog") return { models, providers: [] };
      if (method === "agents.models") return models;
      if (method === "system.info") return signedIn;
      if (method === "app.settings.get") return { enabledHarnesses: ["codex", "claude"] };
      if (method === "claude.accounts.list")
        return {
          defaultId: "mine",
          accounts: [
            { id: "mine", name: "My Claude", status: "ready" },
            { id: "work", name: "Work Claude", status: "ready" },
          ],
        };
      if (method === "providers.usage")
        return { status: "available", windows: [{ id: "seven_day", label: "Weekly", usedPercent: params.claudeAccountId === "work" ? 13 : 21, remainingPercent: null }] };
      if (method === "threads.update") return saved;
      return {};
    });
    function Picker({ activity }: { activity: ThreadSummary["activity"] }) {
      const settings = useConversationSettings({ thread, activeRun: undefined });
      const accounts = useThreadAccounts({ ...thread, activity }, null, settings.queueClaudeAccount);
      return <ComposerModelPicker value={settings.choice} accounts={accounts} onChange={settings.selectModel} />;
    }
    const client = new QueryClient();
    const show = (activity: ThreadSummary["activity"]) => (
      <QueryClientProvider client={client}>
        <Picker activity={activity} />
      </QueryClientProvider>
    );
    const ui = render(show("running"));
    fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
    fireEvent.click(await screen.findByRole("button", { name: "Provider & account" }));
    const mine = await screen.findByRole("button", { name: /^My Claude Week 79% left/ });
    fireEvent.click(mine);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Sonnet/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
    const work = await screen.findByRole("button", { name: /^Work Claude Week 87% left/ });
    expect(screen.queryByRole("button", { name: /^Claude Code/ })).toBeNull();
    fireEvent.click(work);
    const sonnet = await screen.findByRole<HTMLButtonElement>("button", { name: /^Sonnet/ });
    expect(sonnet.disabled).toBe(true);
    expect(sonnet.getAttribute("aria-description")).toBe("Switch accounts when this turn ends.");
    fireEvent.click(sonnet);
    expect(screen.getByRole("button", { name: "Provider & account" }).textContent).toContain("Work Claude");
    expect(screen.getByRole("button", { name: "Choose model" }).textContent).toContain("GPT");
    expect(mocks.call).toHaveBeenCalledWith("agents.modelCatalog", { claudeAccountId: "work" });
    expect(mocks.call).not.toHaveBeenCalledWith("threads.update", expect.anything());
    expect(mocks.call).not.toHaveBeenCalledWith("threads.switchClaudeAccount", expect.anything());
    ui.rerender(show("idle"));
    await waitFor(() => expect(sonnet.disabled).toBe(false));
    expect(mocks.call).not.toHaveBeenCalledWith("threads.update", expect.anything());
    fireEvent.click(sonnet);
    await waitFor(() => expect(mocks.call).toHaveBeenCalledWith("threads.update", { id: "thread", patch: expect.objectContaining({ agent: "claude", model: "sonnet" }) }));
    expect(mocks.call).not.toHaveBeenCalledWith("threads.switchClaudeAccount", expect.anything());
    finishSave();
    await waitFor(() => expect(mocks.call).toHaveBeenCalledWith("threads.switchClaudeAccount", { id: "thread", claudeAccountId: "work" }));
  });

  it("shows a weekly-only limit without a leading separator in both composer menus", async () => {
    mocks.call.mockImplementation(async (method) => {
      if (method === "agents.modelCatalog") return { models, providers: [] };
      if (method === "providers.usage") return { status: "available", windows: [{ id: "seven_day", label: "Weekly", usedPercent: 6, remainingPercent: null }] };
      return info;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ComposerModelPicker value={{ agent: "codex", model: "gpt", effort: null }} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
    const header = await screen.findByRole("button", { name: "Provider & account" });
    await within(header).findByText("94%");
    fireEvent.click(header);
    const codex = await screen.findByRole("button", { name: /^Codex Week 94% left$/ });
    for (const row of [header, codex]) {
      expect(row.textContent).not.toContain("·");
      expect(row.textContent).not.toContain("5h");
    }
  });

  it("compares account limits before switching and explains a locked account on demand", async () => {
    const choose = vi.fn();
    const accounts = {
      current: "mine",
      choose,
      blocked: "Accounts are kept separate, so this conversation stays on its account.",
      accounts: [
        { id: "mine", name: "Personal", status: "ready" as const },
        { id: "work", name: "Work", status: "ready" as const },
      ],
    };
    mocks.call.mockImplementation(async (method, params) => {
      if (method === "agents.modelCatalog") return { models, providers: [] };
      if (method === "providers.usage") {
        const work = params.claudeAccountId === "work";
        return {
          status: "available",
          windows: [
            { id: "five_hour", label: "5-hour", usedPercent: work ? 100 : 70, remainingPercent: null },
            { id: "seven_day", label: "Weekly", usedPercent: work ? 18 : 39, remainingPercent: null },
          ],
        };
      }
      return { ...info, harnesses: info.harnesses.map((row) => ({ ...row, state: "ready" })) };
    });
    const client = new QueryClient();
    const show = (blocked?: string) => (
      <QueryClientProvider client={client}>
        <ComposerModelPicker value={{ agent: "claude", model: "sonnet", effort: null }} onChange={vi.fn()} accounts={{ ...accounts, blocked }} />
      </QueryClientProvider>
    );
    const ui = render(show(accounts.blocked));
    fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
    const header = await screen.findByRole("button", { name: "Provider & account" });
    await within(header).findByText("30%");
    expect(within(header).getByText("61%")).toBeTruthy();
    expect(screen.queryByText(accounts.blocked)).toBeNull();
    fireEvent.click(header);
    const work = await screen.findByRole("button", { name: /^Work/ });
    await within(work).findByText("0%");
    expect(within(work).getByText("82%")).toBeTruthy();
    expect(work.getAttribute("aria-disabled")).toBe("true");
    expect(work.dataset["tipDetail"]).toBe(accounts.blocked);
    fireEvent.click(work);
    expect(choose).not.toHaveBeenCalled();
    ui.rerender(show());
    fireEvent.click(work);
    expect(choose).not.toHaveBeenCalled();
    expect(header.textContent).toContain("Work");
    const model = await screen.findByRole("button", { name: /^Sonnet/ });
    expect(model.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(model);
    expect(choose).toHaveBeenCalledWith("work");
  });

  it("previews providers without changing the composer and discards the preview on close", async () => {
    const states: Partial<Record<string, SystemInfo["harnesses"][number]["state"]>> = { claude: "ready", opencode: "sign_in" };
    const signedIn: SystemInfo = { ...info, harnesses: info.harnesses.map((row) => ({ ...row, state: states[row.id] ?? row.state })) };
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models, providers: [{ agent: "opencode", message: "Catalog unavailable" }] } : signedIn));
    const selected = vi.fn();
    function Fixture() {
      const [choice, setChoice] = useState<ModelChoice>({ agent: "codex", model: "gpt", effort: "high" });
      const onChange = (next: ModelChoice) => {
        selected(next);
        setChoice(next);
      };
      return <ComposerModelPicker value={choice} onChange={onChange} />;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Fixture />
      </QueryClientProvider>,
    );
    const trigger = await screen.findByRole("button", { name: "Choose model" });
    fireEvent.click(trigger);
    await waitFor(() => expect((screen.getByRole("button", { name: /GPT default/ }) as HTMLButtonElement).disabled).toBe(false));

    expect(screen.queryByText(/Catalog unavailable/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
    fireEvent.click(screen.getByRole("button", { name: /^Claude Code/ }));
    expect(selected).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Sonnet/ }).getAttribute("aria-pressed")).toBe("false");
    expect(trigger.textContent).toContain("GPT");
    expect(screen.getByRole("dialog", { name: "Choose a model" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
    fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
    expect(selected).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /GPT default/ }).getAttribute("aria-pressed")).toBe("true");

    // A provider that isn't signed in only shows its models.
    fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
    fireEvent.click(screen.getByRole("button", { name: /OpenCode.*Sign in/ }));
    expect(screen.getByText(/Catalog unavailable/)).toBeTruthy();
    expect(rows()).toEqual(["Bigdefault", "Acme Fast"]);
    expect(selected).not.toHaveBeenCalled();
    expect(trigger.textContent).toContain("GPT");
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(trigger);
    expect(await screen.findByRole("button", { name: /GPT default/ })).toBeTruthy();
    expect(selected).not.toHaveBeenCalled();
  });

  it("keeps a chosen Orcling when a provider's tab opens", async () => {
    mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models, providers: [] } : info));
    const orcling = { id: "scout", name: "Scout", look: defaultOrclingLook, settings: { agent: "codex", model: "gpt", effort: "low", fastMode: false } } as unknown as Orcling;
    const onChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ComposerModelPicker value={orcling.settings} onChange={onChange} orclings={{ options: [orcling], selectedId: "scout", onSelect: vi.fn() }} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
    expect(await screen.findByRole("button", { name: /^Scout/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
    // Sign-in hints show once the providers' status has loaded.
    await screen.findByRole("button", { name: /Claude Code.*Sign in/ });
    fireEvent.click(screen.getByRole("button", { name: "OpenCode" }));
    expect(rows()).toEqual(["Bigdefault", "Acme Fast"]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("moves keyboard focus over unavailable rows and selects the focused model", async () => {
    const onChange = vi.fn();
    const unavailable: ModelOption = { ...models[0]!, id: "gpt-unavailable", label: "GPT Unavailable", isDefault: false, unavailable: "Unavailable" };
    const plus: ModelOption = { ...models[0]!, id: "gpt-plus", label: "GPT Plus", isDefault: false, defaultEffort: "high" };
    mocks.call.mockImplementation(async (method) => (method === "system.info" ? info : { models: [models[0], unavailable, plus], providers: [] }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker value={{ agent: "codex", model: "gpt", effort: "low" }} onChange={onChange} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "GPT Low" }));
    const search = screen.getByRole<HTMLInputElement>("textbox", { name: "Search models" });
    const first = await screen.findByRole<HTMLButtonElement>("button", { name: "GPT default" });
    const last = screen.getByRole<HTMLButtonElement>("button", { name: "GPT Plus" });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "GPT Unavailable Unavailable" }).disabled).toBe(true);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.click(last);
    expect(onChange).toHaveBeenCalledWith({ agent: "codex", model: "gpt-plus", effort: "low", fastMode: false });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("takes Add providers to Settings", async () => {
    mocks.call.mockImplementation(async (method: string) => {
      if (method === "agents.modelCatalog" || method === "agents.models.refresh") return { models, providers: [] };
      if (method === "system.info") return info;
      throw new Error(method);
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker value={null} onChange={vi.fn()} />
      </QueryClientProvider>,
    );
    const trigger = await screen.findByRole("button", { name: /Choose a model/ });
    fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Add providers" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ view: "settings" });
  });

  it("shows loading and a retryable error instead of an empty search result", async () => {
    let rejectLoad!: (error: Error) => void;
    mocks.call.mockImplementation((method: string) => {
      if (method === "system.info") return Promise.resolve(info);
      if (method === "app.settings.get") return Promise.resolve({ enabledHarnesses: null });
      return new Promise((_, reject) => {
        rejectLoad = reject;
      });
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ModelPicker value={{ agent: "opencode", model: "retired/model", effort: null }} onChange={vi.fn()} showEffort={false} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "retired/model" }));
    fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "OpenRouter" } });
    expect(screen.getByRole("status").textContent).toBe("Loading models…");
    expect(screen.queryByText("No models match.")).toBeNull();
    await act(async () => rejectLoad(new Error("Offline")));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load models.");
    mocks.call.mockImplementation(async (method: string) => (method === "agents.modelCatalog" || method === "agents.models.refresh" ? { models, providers: [] } : info));
    fireEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
    await screen.findByRole("button", { name: /Acme Fast/ });
    expect(screen.getByLabelText("Search models")).toHaveProperty("value", "OpenRouter");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "retired/model" })).toBeTruthy();
  });

  it("keeps cached choices visible when an open-triggered refresh fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["agents.modelCatalog", {}], { models, providers: [] });
    client.setQueryData(["system.info", {}], info);
    mocks.call.mockRejectedValue(new Error("Offline"));
    render(
      <QueryClientProvider client={client}>
        <ModelPicker value={null} onChange={vi.fn()} placeholder="Low-cost default" showEffort={false} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Low-cost default" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Showing the last loaded list"));
    fireEvent.click(screen.getByRole("button", { name: "OpenCode" }));
    fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "OpenRouter" } });
    expect(screen.getByRole("button", { name: /Acme Fast/ })).toBeTruthy();
  });
});

it("force-refreshes the backend catalog, shows provider failures and preserves a saved model", async () => {
  const onChange = vi.fn();
  mocks.call.mockImplementation(async (method) => {
    if (method === "system.info") return info;
    return { models, providers: [{ agent: "claude", status: "stale", refreshedAt: 1, message: "CLI offline; showing the previous list." }] };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ModelPicker value={{ agent: "codex", model: "saved-old-model", effort: "high" }} onChange={onChange} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /saved-old-model/ }));
  await screen.findByText(/CLI offline/);
  expect(screen.getByText(/Saved model: saved-old-model/)).toBeTruthy();
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh models" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
  await waitFor(() => expect(mocks.call).toHaveBeenCalledWith("agents.models.refresh", {}));
  expect(onChange).not.toHaveBeenCalled();
});

it("shows the verified version after a refresh, keeps the pinned ID in the tooltip and leaves the saved choice alone", async () => {
  const onChange = vi.fn();
  const opus = (label: string): ModelOption => ({ id: "claude-opus-4-6", label, agent: "claude", isDefault: false, efforts: ["low", "medium"], defaultEffort: "medium" });
  const catalog = (label: string) => ({ models: [...models, opus(label)], providers: [{ agent: "claude", status: "ready", refreshedAt: 1, message: null }] });
  mocks.call.mockImplementation(async (method) => {
    if (method === "system.info") return info;
    if (method === "agents.models.refresh") return catalog("Opus 4.6");
    return catalog("Opus");
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ModelPicker value={{ agent: "claude", model: "claude-opus-4-6", effort: "low" }} onChange={onChange} />
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", { name: "Opus Low" });
  expect(trigger.getAttribute("data-tip")).toBe("Opus · claude-opus-4-6");
  fireEvent.click(trigger);
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh models" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
  await screen.findByRole("button", { name: "Opus 4.6 Low" });
  expect(screen.getByRole("button", { name: "Opus 4.6 Low" }).getAttribute("data-tip")).toBe("Opus 4.6 · claude-opus-4-6");
  fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "opus" } });
  expect(screen.getByRole("button", { name: "Opus 4.6" }).getAttribute("data-tip")).toBe("claude-opus-4-6");
  expect(onChange).not.toHaveBeenCalled();
});

it("retains a saved selection when refresh marks its model unavailable and blocks Fast", async () => {
  const onChange = vi.fn();
  const model: ModelOption = { ...models[0]!, fastMode: { supported: true } };
  const unavailable = { ...model, unavailable: "Account quota ended." };
  mocks.call.mockImplementation(async (method) => {
    if (method === "system.info") return info;
    return { models: [method === "agents.models.refresh" ? unavailable : model], providers: [] };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ModelPicker value={{ agent: "codex", model: "gpt", effort: "high", fastMode: true }} onChange={onChange} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "GPT High" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh models" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
  await screen.findByText("Account quota ended.");
  const selected = screen.getByRole("button", { name: "GPT Account quota ended." });
  expect(selected.getAttribute("aria-pressed")).toBe("true");
  expect((selected as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Fast mode" }).getAttribute("data-blocked")).toBe("true");
  expect(onChange).not.toHaveBeenCalled();
});

it("shows the newest Claude families, searches hidden versions, and keeps an older selection visible", async () => {
  const labels = [
    "Opus 5.5",
    "Fable 5.2",
    "Sonnet 5.5",
    "Haiku 5.5",
    "Fable 5.1",
    "Haiku 4.5",
    "Sonnet 5",
    "Opus 5",
    "Fable 5",
    "Opus 4.8",
    "Opus 4.7",
    "Opus 4.6",
    "Sonnet 4.6",
    "Mythos 5.2",
    "Mythos 5.1",
    "Opus 4.5",
  ];
  const catalog = labels.map((label) => ({ ...models[1]!, id: label, label, isDefault: label === "Sonnet 5.5", legacy: label === "Opus 4.5" }));
  mocks.call.mockImplementation(async (method) => {
    if (method === "agents.modelCatalog") return { models: catalog, providers: [] };
    return { ...info, harnesses: info.harnesses.map((row) => ({ ...row, state: "ready" })) };
  });
  function Picker() {
    const [choice, setChoice] = useState<ModelChoice>({ agent: "claude", model: "Sonnet 5.5", effort: null });
    return <ComposerModelPicker value={choice} onChange={setChoice} />;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Picker />
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", { name: "Choose model" });
  fireEvent.click(trigger);
  const more = await screen.findByRole("button", { name: "More models · 11" });
  const latest = ["Opus 5.5", "Fable 5.2", "Sonnet 5.5default", "Haiku 5.5", "Mythos 5.2"];
  expect(rows()).toEqual(latest);
  fireEvent.click(more);
  expect(rows()).toHaveLength(16);
  const flyout = await screen.findByRole("dialog", { name: "More models" });
  expect(within(flyout).getAllByRole("button")).toHaveLength(11);
  expect(within(flyout).queryByText("Opus 5.5")).toBeNull();
  fireEvent.keyDown(flyout, { key: "ArrowLeft" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "More models" })).toBeNull());
  expect(rows()).toEqual(latest);
  const search = screen.getByLabelText("Search models");
  fireEvent.change(search, { target: { value: "opus 4.5" } });
  expect(rows()).toEqual(["Opus 4.5legacy"]);
  fireEvent.change(search, { target: { value: "fable 5.1" } });
  fireEvent.click(screen.getByRole("button", { name: "Fable 5.1" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(trigger);
  expect(await screen.findByRole("button", { name: "More models · 10" })).toBeTruthy();
  expect(rows()).toEqual(["Fable 5.1", ...latest]);
  fireEvent.click(screen.getByRole("button", { name: "More models · 10" }));
  expect(new Set(rows()).size).toBe(16);
  expect(rows()).toHaveLength(16);
  fireEvent.click(screen.getByRole("button", { name: "Opus 4.7" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger.textContent).toContain("Opus 4.7");
});

it("keeps Codex variants distinct and compares version numbers even out of order", async () => {
  const catalog = ["GPT-6.2-Astra", "GPT-6-Sol", "GPT-6.10-Astra", "GPT-6.1-Sol", "GPT-6-Luna"].map((label) => ({ ...models[0]!, label, id: label, isDefault: false }));
  mocks.call.mockImplementation(async (method) => (method === "agents.modelCatalog" ? { models: catalog, providers: [] } : info));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ComposerModelPicker value={{ agent: "codex", model: "GPT-6-Luna", effort: null }} onChange={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
  await screen.findByRole("button", { name: "More models · 2" });
  expect(rows()).toEqual(["GPT-6.10-Astra", "GPT-6.1-Sol", "GPT-6-Luna"]);
});

it("finds legacy models by search, labels them, and never picks one by default", async () => {
  const legacy: ModelOption = {
    id: "gpt-old",
    label: "GPT Old",
    agent: "codex",
    isDefault: false,
    efforts: [],
    defaultEffort: null,
    legacy: true,
    provider: { id: "codex", label: "ChatGPT account" },
  };
  const catalog = { models: [...models, legacy], providers: [] };
  expect(defaultChoice([legacy, { ...legacy, id: "gpt-older" }], "codex")).toBeNull();
  mocks.call.mockImplementation(async (method: string) => (method === "system.info" ? info : catalog));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ModelPicker value={{ agent: "codex", model: "gpt", effort: "low" }} onChange={vi.fn()} />
    </QueryClientProvider>,
  );
  const trigger = await screen.findByRole("button", { name: /GPT/ });
  fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
  fireEvent.click(trigger);
  expect(rows()).toEqual(["GPTdefault"]);
  fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "old" } });
  expect(rows()).toEqual(["GPT Oldlegacy"]);
});

it.each([false, true])("offers only enabled agents even when a cached catalog and selection include disabled ones (composer=%s)", async (composer) => {
  mocks.call.mockImplementation(async (method) => {
    if (method === "app.settings.get") return { enabledHarnesses: ["codex"] };
    if (method === "agents.modelCatalog") return { models, providers: [] };
    return info;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["app.settings.get", {}], { enabledHarnesses: ["codex"] });
  render(
    <QueryClientProvider client={client}>
      {composer ? (
        <ComposerModelPicker value={{ agent: "opencode", model: "opencode/big", effort: null }} onChange={vi.fn()} />
      ) : (
        <ModelPicker value={{ agent: "opencode", model: "opencode/big", effort: null }} onChange={vi.fn()} />
      )}
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: composer ? "Choose model" : "Choose a model" }));
  if (composer) fireEvent.click(screen.getByRole("button", { name: "Provider & account" }));
  await screen.findByRole("button", { name: /^Codex/ });
  expect(screen.queryByRole("button", { name: "OpenCode" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Claude Code/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Oh My Pi/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Cursor/ })).toBeNull();
  if (composer) fireEvent.keyDown(screen.getByRole("button", { name: /^Codex/ }), { key: "ArrowLeft" });
  expect(rows()).toEqual(["GPTdefault"]);
});
