import { Schedule, type Automation, type DescribedAutomation } from "@openorc/protocol";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../lib/client";
import { useLayout } from "../lib/layout";
import { core } from "../lib/rpc";
import { useRouter } from "../lib/router";
import { spaceNavigation } from "../lib/space-navigation";
import { Scheduled } from "./Scheduled";

vi.mock("../lib/rpc", () => ({ core: { call: vi.fn(), onReady: vi.fn(), onPush: () => () => {} } }));
vi.mock("../components/TopBar", () => ({
  TopBar: ({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) => (
    <div>
      {children}
      {actions}
    </div>
  ),
}));
vi.mock("../components/ModelPicker", () => {
  const Picker = ({ value, onChange }: { value: { model: string | null } | null; onChange: (choice: { agent: "codex"; model: string; effort: null; fastMode: false }) => void }) => (
    <button type="button" onClick={() => onChange({ agent: "codex", model: "model", effort: null, fastMode: false })}>
      {value ? "Model selected" : "Choose model"}
    </button>
  );
  return { ModelPicker: Picker, ComposerModelPicker: Picker, defaultChoice: () => null };
});
function savedSchedule() {
  return Schedule.parse({
    id: "schedule",
    projectId: "project",
    title: "Review",
    prompt: "Inspect the repository",
    agent: "codex",
    model: "model",
    effort: null,
    mode: "plan",
    permissionMode: "trusted",
    workspaceMode: "current",
    everyMinutes: 60,
    version: 1,
    enabled: true,
    lastRunAt: null,
    nextRunAt: 2,
    lastThreadId: null,
    createdAt: 1,
    updatedAt: 1,
    executionTarget: { kind: "model", settings: { agent: "codex", model: "model", effort: null, fastMode: false } },
  });
}

let schedule: Schedule | null;
let others: Schedule[];
let saveFailure: boolean;
let rules: Automation[];
let described: DescribedAutomation[];
beforeEach(() => {
  schedule = null;
  others = [];
  rules = [];
  described = [];
  saveFailure = false;
  useLayout.setState({ workspace: "all" });
  vi.mocked(core.call).mockImplementation(async (method, _input) => {
    if (method === "projects.list")
      return [
        { id: "project", name: "Project", rootPath: "/tmp/project" },
        { id: "other", name: "Other project", rootPath: "/tmp/other" },
      ] as never;
    if (method === "spaces.projects") return spaceNavigation.getState().inventory.find((space) => space.id === ("spaceId" in _input ? _input.spaceId : undefined))?.projects as never;
    if (method === "schedules.list") return [...(schedule ? [schedule] : []), ...others] as never;
    if (method === "board.jobs" || method === "board.columns") return [];
    if (method === "automations.list") return rules as never;
    if (method === "automations.described") return described as never;
    if (method === "automations.switch" || method === "automations.forget") return null as never;
    if (method === "automations.describe") return { threadId: "drafting" } as never;
    if (method === "threads.get") return { id: "drafting", agent: "codex", activity: "running", session: { status: "live" } } as never;
    if (method === "agents.models") return [];
    if (method === "system.info") return { harnesses: [{ id: "codex", state: "ready", path: "/bin/codex", version: "1", revision: 1 }] } as never;
    if (method === "app.settings.get") return { defaultPermissionMode: "trusted" } as never;
    if (method === "schedules.update") {
      if (saveFailure) throw new Error("Save unavailable");
      return schedule as never;
    }
    if (method === "schedules.create") return schedule as never;
    throw new Error(`Unexpected RPC: ${method}`);
  });
});
afterEach(() => {
  cleanup();
  if (spaceNavigation.getState().key) spaceNavigation.getState().end();
  queryClient.clear();
  vi.resetAllMocks();
});

it("preserves the existing unscoped list and scopes schedules to the selected space's local projects", async () => {
  schedule = savedSchedule();
  others = [{ ...savedSchedule(), id: "other-schedule", projectId: "other", title: "Other review" }];
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  await screen.findByText("Other review");
  const project = (id: string) => ({ key: id, name: id, repo: null, localProjectId: id, hostedProjectId: null, connected: false });
  act(() => {
    spaceNavigation.getState().initialize("schedules", "personal", [
      { id: "personal", personal: true, projects: [project("other")], threads: [], taskIds: [] },
      { id: "birch", personal: false, projects: [project("project")], threads: [], taskIds: [] },
    ]);
    spaceNavigation.getState().select("birch");
  });
  await screen.findByText("Review");
  await waitFor(() => expect(screen.queryByText("Other review")).toBeNull());
});

it("lists what runs above what is paused, which keeps its row with its switch off", async () => {
  schedule = { ...savedSchedule(), id: "paused", title: "Nightly docs", enabled: false };
  others = [savedSchedule()];
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  const quiet = (await screen.findByText("Nightly docs")).closest<HTMLElement>("[data-schedule]")!;
  const running = screen.getByText("Review").closest<HTMLElement>("[data-schedule]")!;
  expect(running.compareDocumentPosition(quiet) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(quiet.dataset["tone"]).toBe("off");
  expect(within(quiet).getByText("Paused")).toBeTruthy();
  expect(within(quiet).getByRole<HTMLInputElement>("switch", { name: "Resume schedule" }).checked).toBe(false);
  expect(within(running).getByRole<HTMLInputElement>("switch", { name: "Pause schedule" }).checked).toBe(true);
  expect(screen.getByRole("heading", { name: "Your automations 2" })).toBeTruthy();
});

it("says the last run as a dot and a word, and opens the thread a run left", async () => {
  const failed = {
    id: "f",
    state: "failed",
    trigger: "timer",
    scheduledFor: null,
    threadId: "run-thread",
    executionId: null,
    reason: "The agent stopped.",
    createdAt: Date.now() - 3_600_000,
    finishedAt: null,
  } as const;
  schedule = { ...savedSchedule(), lastFire: failed };
  others = [{ ...savedSchedule(), id: "quiet", title: "Nightly docs", enabled: true, lastRunAt: Date.now() - 7_200_000 }];
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  await screen.findByText("Failed 1h ago");
  expect(screen.getByText("Ran 2h ago")).toBeTruthy();
  expect(screen.queryByText("The agent stopped.")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Open thread" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Open thread" }));
  expect(useRouter.getState().route).toMatchObject({ view: "thread", threadId: "run-thread" });
});

it("keeps the reason of a failed run that left no thread under its row", async () => {
  schedule = {
    ...savedSchedule(),
    lastFire: {
      id: "f",
      state: "failed",
      trigger: "timer",
      scheduledFor: null,
      threadId: null,
      executionId: null,
      reason: "The project folder is gone.",
      createdAt: Date.now() - 60_000,
      finishedAt: null,
    },
  };
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  await screen.findByText("The project folder is gone.");
  expect(screen.queryByRole("button", { name: "Open thread" })).toBeNull();
});

it("retains an edited schedule when a newer version arrives and reloads only on request", async () => {
  schedule = savedSchedule();
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("Review"));
  const name = screen.getByPlaceholderText("Nightly dependency check") as HTMLInputElement;
  fireEvent.change(name, { target: { value: "Local edit" } });
  schedule = { ...schedule, title: "Remote edit", version: 2 };
  await queryClient.invalidateQueries({ queryKey: ["schedules.list", {}] });
  await screen.findByText(/This schedule changed elsewhere/);
  expect(name.value).toBe("Local edit");
  fireEvent.click(screen.getByRole("button", { name: "Load saved schedule" }));
  await waitFor(() => expect((screen.getByPlaceholderText("Nightly dependency check") as HTMLInputElement).value).toBe("Remote edit"));
});

it("preserves a failed save for retry", async () => {
  schedule = savedSchedule();
  saveFailure = true;
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("Review"));
  const name = screen.getByPlaceholderText("Nightly dependency check") as HTMLInputElement;
  fireEvent.change(name, { target: { value: "Unsent review" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/Save unavailable Your draft is kept in this editor/);
  expect(name.value).toBe("Unsent review");
});

it("offers a schedule only the Claude accounts its project uses, moving one saved before onto the project's default", async () => {
  schedule = Schedule.parse({
    ...savedSchedule(),
    agent: "claude",
    claudeAccountId: "work",
    executionTarget: { kind: "model", settings: { agent: "claude", model: "model", effort: null, fastMode: false } },
  });
  const account = (id: string) => ({ id, name: id, kind: "managed", enabled: true, createdAt: 1, status: "ready", email: null, organization: null, message: null });
  const base = vi.mocked(core.call).getMockImplementation()!;
  vi.mocked(core.call).mockImplementation((async (method: string, input: never) => {
    if (method === "projects.list")
      return [{ id: "project", name: "Project", settings: { claudeAccounts: { only: true, accountIds: ["personal", "client"], defaultId: "personal", autoSwitch: false } } }];
    if (method === "claude.accounts.list") return { defaultId: "work", accounts: ["work", "personal", "client"].map(account) };
    return base(method as never, input);
  }) as never);
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("Review"));
  const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Claude account" });
  await waitFor(() => expect([...picker.options].map((option) => option.value)).toEqual(["personal", "client"]));
  expect(picker.value).toBe("personal");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("schedules.update", expect.objectContaining({ patch: expect.objectContaining({ claudeAccountId: "personal" }) })));
});

it("lists an automation by what sets it off and who acts, and a draft an agent wrote first, which opens on its page", async () => {
  const rule = (more: Partial<Automation>): Automation => ({
    id: "rule",
    projectId: "project",
    taskId: null,
    name: "Fix failed checks",
    trigger: { kind: "pull_request", on: "checks_failed", scope: "ours" },
    actions: [{ kind: "agent", prompt: "Fix them.", choice: null }],
    enabled: true,
    proposed: false,
    madeBy: null,
    lastRun: null,
    watchingSince: 1,
    problem: null,
    createdAt: 1,
    ...more,
  });
  rules = [
    rule({ problem: "gh: not signed in" }),
    rule({
      id: "proposed",
      name: "Issues become tasks",
      trigger: { kind: "check", what: "An issue was opened", command: "gh issue list", everyMinutes: 15 },
      actions: [
        { kind: "task", stage: "backlog", columnId: null },
        { kind: "agent", prompt: "Triage it.", choice: null },
      ],
      enabled: false,
      proposed: true,
      madeBy: { agent: "codex", threadId: "thread", threadTitle: "Ship 1.3.0" },
    }),
  ];
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  // The ready-made one of the same name leaves the tray once the list says it is added.
  const kept = (await screen.findByText("Fix failed checks", { selector: ".schedule-row-name" })).closest<HTMLElement>("[data-automation]")!;
  expect(kept.querySelector(".schedule-when")!.textContent).toBe("When checks fail on a pull request from your threads → An agent · Project");
  expect(within(kept).getByText("Needs you")).toBeTruthy();
  expect(within(kept).getByRole("status").textContent).toBe("gh: not signed in");
  const draft = screen.getByText("Issues become tasks").closest<HTMLElement>("[data-automation]")!;
  expect(draft.compareDocumentPosition(kept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(draft.querySelector(".schedule-when")!.textContent).toBe("When: An issue was opened → New task in Backlog, then an agent · Project");
  expect(within(draft).getByText("Draft")).toBeTruthy();
  // A draft is turned on from its page, once read.
  expect(within(draft).queryByRole("switch")).toBeNull();
  fireEvent.click(within(draft).getByText("Issues become tasks"));
  expect(useRouter.getState().route).toEqual({ view: "automation", automationId: "proposed" });
});

it("sends what a person describes to an agent to draft, and shows the drafting first until it is dismissed", async () => {
  schedule = savedSchedule();
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Describe an automation" });
  await waitFor(() => expect(box.disabled).toBe(false));
  const words = "When a pull request merges, add it to the changelog";
  fireEvent.change(box, { target: { value: words } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("automations.describe", { projectId: "project", words, choice: null }));
  await waitFor(() => expect(box.value).toBe(""));
  described = [{ threadId: "drafting", projectId: "project", words, createdAt: 1 }];
  await queryClient.invalidateQueries({ queryKey: ["automations.described"] });
  const row = (await screen.findByText(words)).closest<HTMLElement>("[data-described]")!;
  expect(row.compareDocumentPosition(screen.getByText("Review")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await within(row).findByText("Codex is drafting it · Project");
  expect(within(row).getByText("Drafting")).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("automations.forget", { threadId: "drafting" }));
});

it("offers the ready-made automations a project has not added, all of them on request, and opens a rule filled in", async () => {
  schedule = savedSchedule();
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  const ready = (await screen.findByText("Ready-made")).closest<HTMLElement>(".automations-ready")!;
  const names = () => [...ready.querySelectorAll(".automations-ready-name")].map((name) => name.textContent);
  await waitFor(() => expect(names()).toEqual(["Fix failed checks", "Review new pull requests", "Triage new tasks"]));
  fireEvent.click(within(ready).getByRole("button", { name: "All 9" }));
  expect(names()).toHaveLength(9);
  fireEvent.click(within(ready).getByText("Review new pull requests"));
  expect(useRouter.getState().route).toEqual({ view: "newautomation", projectId: "project", made: "review_new_pull_requests" });
});

it("shows every ready-made automation while nothing is set up", async () => {
  render(
    <QueryClientProvider client={queryClient}>
      <Scheduled />
    </QueryClientProvider>,
  );
  const ready = (await screen.findByText("Ready-made")).closest<HTMLElement>(".automations-ready")!;
  await waitFor(() => expect(ready.querySelectorAll(".automations-ready-name")).toHaveLength(9));
  expect(within(ready).queryByRole("button", { name: /^All/ })).toBeNull();
  expect(screen.queryByRole("heading", { name: /Your automations/ })).toBeNull();
});
