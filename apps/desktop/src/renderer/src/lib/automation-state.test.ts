import type { Automation, AutomationRun } from "@openorc/protocol";
import { expect, it } from "vitest";
import { automationGlance, draftingGlance, runDays, runGlance } from "./automation-state";

const NOW = new Date(2026, 11, 11, 15, 0).getTime();
const HOUR = 3_600_000;

const run = (more: Partial<AutomationRun>): AutomationRun => ({ key: "r", at: NOW - HOUR, title: "Add retries", threadId: "t", pull: 42, problem: null, verdict: null, ...more });
const automation = (more: Partial<Automation>): Automation => ({
  id: "a",
  projectId: "p",
  taskId: null,
  name: "Review new pull requests",
  trigger: { kind: "pull_request", on: "opened", scope: "any" },
  actions: [{ kind: "review", choice: null }],
  enabled: true,
  proposed: false,
  madeBy: null,
  lastRun: null,
  watchingSince: NOW - 2 * HOUR,
  problem: null,
  createdAt: 1,
  ...more,
});

it("reads an automation's row in order: a draft, switched off or paused, stuck, its last run going, then when it last ran", () => {
  const glance = (more: Partial<Automation>, activity?: "running" | "waiting" | "idle") => automationGlance(automation(more), activity, NOW).words;
  expect(glance({ proposed: true, enabled: false, problem: "gh: not signed in" })).toBe("Draft");
  expect(glance({ enabled: false, problem: "gh: not signed in" })).toBe("Switched off");
  expect(glance({ enabled: false, lastRun: run({}) })).toBe("Paused");
  expect(glance({ problem: "gh: not signed in", lastRun: run({}) }, "running")).toBe("Needs you");
  expect(glance({ lastRun: run({}) }, "running")).toBe("Reviewing #42");
  expect(glance({ lastRun: run({}) }, "waiting")).toBe("Needs you");
  expect(glance({ lastRun: run({ problem: "The review wasn't posted: no access." }) }, "idle")).toBe("Failed 1h ago");
  expect(glance({ lastRun: run({}) }, "idle")).toBe("Ran 1h ago");
  expect(glance({})).toBe("Watching");
  expect(glance({ trigger: { kind: "program", id: "w", what: "A Slack message" } })).toBe("Listening");
});

it("ends a review's run once it posted, whatever its thread does next", () => {
  const review = automation({});
  expect(runGlance(review, run({ verdict: "approve" }), "running")).toEqual({ words: "Approved", tone: "ok" });
  expect(runGlance(review, run({ verdict: "request_changes" }), undefined).words).toBe("Requested changes");
  expect(runGlance(review, run({}), "running").words).toBe("Reviewing");
  expect(runGlance(review, run({ problem: "The review wasn't posted: no access." }), "idle").words).toBe("Not posted");
  expect(runGlance(review, run({ problem: "The project folder is gone.", threadId: null }), undefined).words).toBe("Failed");
  const agent = automation({ actions: [{ kind: "agent", prompt: "Fix it.", choice: null }] });
  expect(runGlance(agent, run({}), "running").words).toBe("Running");
  expect(runGlance(agent, run({}), "idle").words).toBe("Done");
});

it("reads a drafting thread as drafting until its turn ends, then as waiting on the person or failed", () => {
  expect(draftingGlance(undefined).words).toBe("Drafting");
  expect(draftingGlance({ activity: "running", session: { status: "live" } } as never).words).toBe("Drafting");
  expect(draftingGlance({ activity: "idle", session: { status: "error" } } as never).words).toBe("Failed");
  expect(draftingGlance({ activity: "waiting", session: { status: "live" } } as never).words).toBe("Needs you");
});

it("counts runs a day over the last days, oldest first, marking a day with a failed run", () => {
  const days = runDays(
    [
      { at: NOW - HOUR, failed: false },
      { at: NOW - 2 * HOUR, failed: true },
      { at: NOW - 26 * HOUR, failed: false },
      { at: NOW - 40 * 24 * HOUR, failed: true },
    ],
    30,
    NOW,
  );
  expect(days).toHaveLength(30);
  expect(days.at(-1)).toMatchObject({ count: 2, failed: true });
  expect(days.at(-2)).toMatchObject({ count: 1, failed: false });
  expect(days.reduce((sum, day) => sum + day.count, 0)).toBe(3);
});
