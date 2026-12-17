import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WorkEvidence, WorkSuggestion } from "@openorc/protocol";
import { readNewThreadDraft, writeNewThreadDraft } from "../../lib/new-thread-draft";
import { useRouter } from "../../lib/router";
import { NextSection } from "./DashboardNext";

const dismiss = vi.fn();
const openExternal = vi.fn();
vi.mock("../../lib/client", () => ({ useRpc: () => ({ data: undefined }), useRpcMutation: () => ({ mutate: dismiss }) }));
vi.mock("../../lib/rpc", () => ({ core: { call: vi.fn() } }));
vi.mock("../../lib/space-queries", () => ({ useInSpace: () => () => true, useSpaceProjects: () => ({ data: [{ id: "project-1", name: "studio" }] }) }));

const evidence: WorkEvidence[] = [
  { kind: "session", label: null, title: "Phone send retry", detail: "Ended with sends still dropped after a reconnect.", opens: { what: "thread", threadId: "thread-1" } },
  { kind: "pull", label: "PR #63", title: "Instant thread starts", detail: "Draft", opens: { what: "pull", number: 63 } },
  { kind: "session", label: null, title: "Outbox recovery", detail: "Stopped before the fix was tested.", opens: { what: "task", taskId: "task-1" } },
  { kind: "issue", label: "#47", title: "New thread button is hard to hit", detail: "bug", opens: { what: "page", url: "https://github.com/acme/app/issues/47" } },
  { kind: "lesson", label: null, title: "Reset the Working timer on retry", detail: "Retrying a failed send must reset its timer.", opens: null },
];
const suggestion: WorkSuggestion = {
  id: "s1",
  projectId: "project-1",
  title: "Fix the retry that gives up",
  reason: "Two sessions hit the same dropped send.",
  why: "Sends are lost after the link reconnects, and two sessions ended without a fix. Every lost send is a message the person has to write again.",
  evidence,
  prompt: "Find why the retry gives up after a reconnect and fix it.",
  generatedAt: 1,
};

const opened = () => screen.getByRole("button", { name: suggestion.title }).getAttribute("aria-expanded");
const pill = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  Object.assign(window, { openorc: { openExternal } });
  useRouter.getState().navigate({ view: "dashboard" });
  render(<NextSection projectId={null} suggestions={[suggestion]} />);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("a suggestion opens in place to its fuller case and what it stands on", () => {
  expect(opened()).toBe("false");
  expect(screen.getByText(suggestion.why).closest("[hidden]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: suggestion.title }));
  expect(opened()).toBe("true");
  expect(screen.getByText(suggestion.why).closest("[hidden]")).toBeNull();
  expect(screen.getByText("Retrying a failed send must reset its timer.", { exact: false })).toBeTruthy();
});

test("a pill opens what it names, and one that counts several or names a note opens the row", () => {
  expect(["2 sessions", "PR #63", "#47", "1 lesson"].map((name) => pill(name).textContent)).toEqual(["2 sessions", "PR #63", "#47", "1 lesson"]);
  fireEvent.click(pill("#47"));
  expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/app/issues/47");
  expect(opened()).toBe("false");
  fireEvent.click(pill("1 lesson"));
  expect(opened()).toBe("true");
  fireEvent.click(pill("2 sessions"));
  expect(opened()).toBe("true");
  fireEvent.click(pill("PR #63"));
  expect(useRouter.getState().route).toMatchObject({ view: "pull", projectId: "project-1", number: 63 });
});

test("Start writes the brief into New thread after the words waiting there, and once however often it is pressed", () => {
  const drafted = () => readNewThreadDraft(suggestion.projectId);
  writeNewThreadDraft({ ...drafted(), prompt: "Check the outbox first." });
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(useRouter.getState().route).toMatchObject({ view: "newthread", projectId: "project-1" });
  expect(drafted().prompt).toBe(`Check the outbox first.\n\n${suggestion.prompt}`);
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(drafted().prompt).toBe(`Check the outbox first.\n\n${suggestion.prompt}`);
});

test("Start puts its brief in place of another listed suggestion's brief waiting alone in New thread", () => {
  cleanup();
  const guide: WorkSuggestion = { ...suggestion, id: "s2", title: "Write the export format guide", prompt: "Write the export format guide." };
  writeNewThreadDraft({ ...readNewThreadDraft(suggestion.projectId), prompt: guide.prompt });
  render(<NextSection projectId={null} suggestions={[suggestion, guide]} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Start" })[0]!);
  expect(readNewThreadDraft(suggestion.projectId).prompt).toBe(suggestion.prompt);
});

test("each thing a suggestion stands on opens its own thread, task or page", () => {
  fireEvent.click(screen.getByRole("button", { name: suggestion.title }));
  fireEvent.click(screen.getByRole("button", { name: /Phone send retry/ }));
  expect(useRouter.getState().route).toMatchObject({ view: "thread", threadId: "thread-1" });
  fireEvent.click(screen.getByRole("button", { name: /Outbox recovery/ }));
  expect(useRouter.getState().route).toMatchObject({ view: "task", taskId: "task-1" });
  expect(screen.queryByRole("button", { name: /Reset the Working timer/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: `Dismiss ${suggestion.title}` }));
  expect(dismiss).toHaveBeenCalledWith({ id: "s1" });
});
