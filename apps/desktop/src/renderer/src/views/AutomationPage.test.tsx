import type { Automation, AutomationRun } from "@openorc/protocol";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../lib/client";
import { core } from "../lib/rpc";
import { useRouter } from "../lib/router";
import { AutomationPage } from "./AutomationPage";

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
  const Picker = ({ value }: { value: { model: string | null } | null }) => <button type="button">{value ? "Model selected" : "Choose model"}</button>;
  return { ModelPicker: Picker, ComposerModelPicker: Picker, defaultChoice: () => null };
});

const automation = (more: Partial<Automation>): Automation => ({
  id: "review",
  projectId: "project",
  taskId: null,
  name: "Review new pull requests",
  trigger: { kind: "pull_request", on: "opened", scope: "any" },
  actions: [{ kind: "review", choice: null }],
  enabled: true,
  proposed: false,
  madeBy: null,
  lastRun: null,
  watchingSince: Date.now() - 86_400_000,
  problem: null,
  createdAt: 1,
  ...more,
});

let rules: Automation[];
let runs: AutomationRun[];
let history: { at: number; failed: boolean }[];
let appSetUp: boolean;
beforeEach(() => {
  rules = [];
  runs = [];
  history = [];
  appSetUp = true;
  vi.mocked(core.call).mockImplementation(async (method, input) => {
    if (method === "projects.list") return [{ id: "project", name: "Project", rootPath: "/tmp/project" }] as never;
    if (method === "automations.list") return rules as never;
    if (method === "automations.runs") return { runs, history } as never;
    if (method === "reviewerApp.get") return { app: appSetUp ? { slug: "reviewer" } : null } as never;
    if (method === "board.columns") return [] as never;
    if (method === "agents.modelCatalog") return { models: [], providers: [] } as never;
    if (method === "app.settings.get") return { defaultPermissionMode: "trusted" } as never;
    if (method === "threads.get") return { id: (input as { id: string }).id, agent: "claude", activity: "idle", session: { status: "idle" } } as never;
    if (method === "automations.switch") return null as never;
    if (method === "automations.save") return automation({ ...(input as Partial<Automation>), id: "saved" }) as never;
    throw new Error(`Unexpected RPC: ${method}`);
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.resetAllMocks();
});

const page = (ui: React.ReactNode) => render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);

it("shows how a kept review is doing: its runs over the month, each pull request with the verdict it posted, or why it wasn't posted", async () => {
  const now = Date.now();
  runs = [
    { key: "r2", at: now - 60_000, title: "Add retries to the uploader", threadId: "t2", pull: 42, problem: null, verdict: "approve" },
    { key: "r1", at: now - 3 * 3_600_000, title: "Fix a typo", threadId: "t1", pull: 41, problem: "The review wasn't posted: GitHub refused it.", verdict: null },
  ];
  history = [
    { at: now - 3 * 3_600_000, failed: true },
    { at: now - 60_000, failed: false },
  ];
  rules = [automation({ lastRun: runs[0]! })];
  page(<AutomationPage automationId="review" />);
  await screen.findByText("2 runs · 1 failed");
  const approved = screen.getByText("Add retries to the uploader").closest<HTMLElement>(".automation-run")!;
  expect(within(approved).getByText("#42")).toBeTruthy();
  expect(within(approved).getByText("Approved")).toBeTruthy();
  const failed = screen.getByText("Fix a typo").closest<HTMLElement>(".automation-run")!;
  expect(within(failed).getByText("Not posted")).toBeTruthy();
  expect(within(failed).getByText("The review wasn't posted: GitHub refused it.")).toBeTruthy();
  fireEvent.click(within(approved).getByText("Add retries to the uploader"));
  expect(useRouter.getState().route).toMatchObject({ view: "thread", threadId: "t2" });
});

it("before its first run, says since when it watches", async () => {
  rules = [automation({})];
  page(<AutomationPage automationId="review" />);
  const pulse = await screen.findByRole("region", { name: "How it is doing" });
  expect(within(pulse).getByText(/^Watching pull requests since .+\. Nothing has set it off yet\.$/)).toBeTruthy();
});

it("keeps edits to a kept automation until they are saved or discarded", async () => {
  rules = [automation({})];
  page(<AutomationPage automationId="review" />);
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  fireEvent.change(name, { target: { value: "Review every pull request" } });
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(name.value).toBe("Review new pull requests");
  fireEvent.change(name, { target: { value: "Review every pull request" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("automations.save", expect.objectContaining({ id: "review", name: "Review every pull request" })));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
});

it("holds a draft an agent wrote until it is turned on, saying who wrote it and in which thread", async () => {
  rules = [automation({ id: "proposed", enabled: false, proposed: true, madeBy: { agent: "codex", threadId: "thread", threadTitle: "Ship 1.3.0" }, watchingSince: null })];
  page(<AutomationPage automationId="proposed" />);
  await screen.findByText("Draft");
  expect(screen.getByText(/^Drafted by Codex in/)).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("region", { name: "How it is doing" })).toBeNull();
  const turnOn = screen.getByRole<HTMLButtonElement>("button", { name: "Turn on" });
  await waitFor(() => expect(turnOn.disabled).toBe(false));
  fireEvent.click(turnOn);
  await waitFor(() => expect(core.call).toHaveBeenCalledWith("automations.switch", { id: "proposed", enabled: true }));
  expect(core.call).not.toHaveBeenCalledWith("automations.save", expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Ship 1.3.0" }));
  expect(useRouter.getState().route).toMatchObject({ view: "thread", threadId: "thread" });
});

it("starts a ready-made one filled in, and once turned on, opens as its own page in the new one's place", async () => {
  page(<AutomationPage automationId={null} fresh={{ view: "newautomation", projectId: "project", made: "fix_failed_checks" }} />);
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("Fix failed checks");
  expect(screen.getByText("New")).toBeTruthy();
  const turnOn = screen.getByRole<HTMLButtonElement>("button", { name: "Turn on" });
  await waitFor(() => expect(turnOn.disabled).toBe(false));
  fireEvent.click(turnOn);
  await waitFor(() => expect(useRouter.getState().route).toEqual({ view: "automation", automationId: "saved" }));
  expect(core.call).toHaveBeenCalledWith(
    "automations.save",
    expect.objectContaining({ projectId: "project", name: "Fix failed checks", trigger: { kind: "pull_request", on: "checks_failed", scope: "ours" } }),
  );
});

it("keeps a review from being turned on before a reviewer app is set up, and offers no posting as you", async () => {
  appSetUp = false;
  page(<AutomationPage automationId={null} fresh={{ view: "newautomation", projectId: "project", made: "review_new_pull_requests" }} />);
  expect((await screen.findByRole("alert")).textContent).toBe("Set up a reviewer app in Settings to post its reviews.");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Turn on" }).disabled).toBe(true);
  expect(screen.getByText("as your reviewer app")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Who the review posts as" })).toBeNull();
});

it("says on a kept review's page to set up a reviewer app once there is none", async () => {
  appSetUp = false;
  rules = [automation({})];
  page(<AutomationPage automationId="review" />);
  expect((await screen.findByRole("alert")).textContent).toBe("Set up a reviewer app in Settings to post its reviews.");
});

it("says so when the automation is gone", async () => {
  page(<AutomationPage automationId="gone" />);
  expect((await screen.findByText("This automation is no longer here.")).getAttribute("role")).toBe("status");
});
