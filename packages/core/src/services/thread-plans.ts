import { audit, plans, runs as runRepo, settings, type Db } from "@openorc/db";
import { executionModeUnavailable, type PermissionPreset, type Run, type Thread } from "@openorc/protocol";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { executionFolder } from "./conversation-folder.js";
import type { RunService } from "./runs.js";
import type { ContinueThreadInput } from "./thread-inputs.js";
import { executionProject } from "./workspace-home.js";

interface ThreadPlanDependencies {
  db: Db;
  runs: Pick<RunService, "threadActivity">;
  thread: (id: string) => Thread;
  rejectRetiredThread: (id: string) => void;
  reopen: (id: string) => void;
  continueThread: (id: string, input: ContinueThreadInput) => Promise<Run>;
}

/** The plans a thread's agent wrote: listed, implemented once per revision, and saved as files in its folder. */
export class ThreadPlans {
  constructor(private readonly deps: ThreadPlanDependencies) {}

  list(id: string) {
    this.deps.thread(id);
    return plans.list(this.deps.db, id);
  }

  async implement(id: string, planId: string, permissionMode: PermissionPreset): Promise<Run> {
    const { db } = this.deps;
    this.deps.rejectRetiredThread(id);
    const thread = this.deps.thread(id);
    const unavailable = executionModeUnavailable(thread.agent, permissionMode);
    if (unavailable) throw new Error(unavailable);
    const receipt = `plan.implementation:${id}:${planId}`;
    const saved = settings.get(db, receipt);
    if (saved) {
      const prior = JSON.parse(saved) as { permissionMode: PermissionPreset; runId?: string };
      if (prior.permissionMode !== permissionMode) throw new Error("This plan revision already has an implementation with a different mode.");
      const run = prior.runId ? runRepo.get(db, prior.runId) : null;
      if (run) return run;
      throw new Error("Implementation was already requested. Check this conversation before retrying; it will not be run twice.");
    }
    const plan = plans.list(db, id)[0];
    if (!plan || plan.id !== planId || plan.state !== "ready" || !plan.text.trim()) throw new Error("The plan changed or is unfinished. Review the latest completed revision first.");
    if (this.deps.runs.threadActivity(id) !== "idle") throw new Error("Wait for this turn to finish before implementing the plan.");
    if (thread.archivedAt) this.deps.reopen(id);
    // Reserve before any await. An uncertain launch never silently replays an implementation.
    settings.set(db, receipt, JSON.stringify({ permissionMode }));
    const run = await this.deps.continueThread(id, {
      agent: thread.agent,
      model: thread.model ?? undefined,
      effort: thread.effort ?? undefined,
      fastMode: thread.fastMode,
      mode: "act",
      permissionMode,
      attachments: undefined,
      prompt: `Implement the approved plan, revision ${plan.revision} (${plan.id}). Follow the selected execution mode.\n\n${plan.text}`,
    });
    settings.set(db, receipt, JSON.stringify({ permissionMode, runId: run.id }));
    audit.record(db, { actor: "user", action: "plan.implement", resourceType: "thread", resourceId: id, metadata: { planId, revision: plan.revision, permissionMode, runId: run.id } });
    return run;
  }

  async export(id: string, planId: string, filename: string): Promise<{ path: string }> {
    const { db } = this.deps;
    const thread = this.deps.thread(id);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/.test(filename) || filename.length > 120) throw new Error("Choose a Markdown filename without directories.");
    const plan = plans.list(db, id).find((p) => p.id === planId);
    if (!plan || plan.state !== "ready") throw new Error("Only completed plan revisions can be exported.");
    const file = path.join(executionFolder({ thread, task: null }, executionProject(db, thread)), filename);
    await writeFile(file, plan.text + "\n", { flag: "wx" });
    audit.record(db, { actor: "user", action: "plan.export", resourceType: "thread", resourceId: id, metadata: { planId, file } });
    return { path: file };
  }
}
