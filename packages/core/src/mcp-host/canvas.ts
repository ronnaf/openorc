import { runs, threads, type Db } from "@openorc/db";
import type { McpHost } from "@openorc/mcp";
import type { CanvasAgent } from "../canvas/agent.js";
import type { RunService } from "../services/runs.js";
import type { RunContext } from "./context.js";
import { conversationSurface } from "./surface.js";

type Dependencies = {
  db: Db;
  runService: Pick<RunService, "isBusy">;
  agent: CanvasAgent;
  assertRunAvailable: RunContext["assertRunAvailable"];
  projectFor: RunContext["projectFor"];
};

/** Every agent draws on its own project's canvases, from the conversation it works in. */
export function createCanvasHost({ db, runService, agent, assertRunAvailable, projectFor }: Dependencies): Pick<McpHost, "canvas"> {
  return {
    canvas: (runId, input) => {
      assertRunAvailable(runId);
      const surface = conversationSurface(db, runService, runId, "Canvas");
      const projectId = projectFor(runId);
      if (!projectId) throw new Error("Canvases belong to a project, and this conversation has none.");
      const threadId = runs.get(db, runId)?.threadId ?? null;
      return agent.run({ projectId, threadId: threadId && threads.get(db, threadId) ? threadId : null, surface }, input);
    },
  };
}
