import { runs } from "@openorc/db";
import { startMcpServer, type OpenOrcMcpServer } from "@openorc/mcp";
import type { OpenOrc } from "../openorc.js";
import type { OpenOrcOptions } from "../options.js";
import { guardContext } from "../remote/policy.js";
import { OnlineTaskTools } from "../services/online-task-tools.js";
import { createBrowserHost } from "./browser.js";
import { createCanvasHost } from "./canvas.js";
import { createComputerHost } from "./computer.js";
import { createContextHost } from "./context.js";
import { createDeviceHost } from "./device.js";
import { createMachineLoadHost } from "./machine-load.js";
import { createMemoryHost } from "./memory.js";
import { createOrclingHost } from "./orcling.js";
import { createRunHost } from "./run.js";
import { createTaskCreateHost } from "./task-create.js";
import { createTasksHost } from "./tasks.js";
import { createThreadsHost } from "./threads.js";

/** The services the core's tools for its agents are made from. */
export type CoreServices = Pick<
  OpenOrc,
  "db" | "threads" | "runs" | "comments" | "refines" | "devices" | "computer" | "canvasAgent" | "memory" | "slack" | "orclings" | "settings" | "pullRequests" | "taskAutomation"
>;

/** The few things the tools need that only the core itself holds. */
export interface CoreOwn {
  /** Read each time, since the account comes and goes. */
  account: () => OpenOrc["account"];
  browser: OpenOrcOptions["browser"];
  dataDir: string;
  planLimits: Parameters<typeof createOrclingHost>[0]["planLimits"];
  call: (method: string, params: unknown) => Promise<unknown>;
  invalidate: (keys: string[]) => void;
}

/** The MCP server this Mac's agents reach the core through: every tool host, over one port. */
export function startCoreMcp(core: CoreServices, own: CoreOwn): Promise<OpenOrcMcpServer> {
  const { assertRunAvailable, taskFor, projectFor } = createContextHost({ db: core.db });
  const threadsHost = createThreadsHost({ threadService: core.threads, db: core.db, assertRunAvailable });
  // A Mac agent's tools for its own project's tasks on OpenOrc Cloud, where the server opens them.
  const online = new OnlineTaskTools({
    account: own.account,
    projectFor: (runId) => {
      try {
        return projectFor(runId);
      } catch {
        return null;
      }
    },
    captureProcess: (runId) => core.runs.captureProcess(runId),
    runOf: (runId) => {
      const run = runs.get(core.db, runId);
      return run ? { threadId: run.threadId, agent: run.agent } : null;
    },
  });
  return startMcpServer({
    ...createRunHost({ runService: core.runs, db: core.db, comments: core.comments, refines: core.refines, assertRunAvailable }),
    ...createBrowserHost({ db: core.db, runService: core.runs, browser: own.browser, assertRunAvailable }),
    ...createDeviceHost({ db: core.db, runService: core.runs, devices: core.devices, assertRunAvailable }),
    ...createCanvasHost({ db: core.db, runService: core.runs, agent: core.canvasAgent, assertRunAvailable, projectFor }),
    ...createComputerHost({ db: core.db, runService: core.runs, computer: core.computer, assertRunAvailable }),
    ...createMemoryHost({ memoryService: core.memory, runService: core.runs, db: core.db, assertRunAvailable, taskFor, projectFor, online }),
    onlineTaskScopes: (runId) => online.scopes(runId),
    execution: {
      available: (runId) => core.slack.executionAvailable(runId),
      context: (runId) => core.slack.executionContext(runId),
      switch: (runId, input) => (input.orclingId ? core.slack.switchToOrcling(runId, input.orclingId, input.instructions) : core.slack.switchExecution(runId, input)),
    },
    ...threadsHost,
    ...createMachineLoadHost({ db: core.db, runService: core.runs, threadService: core.threads, assertRunAvailable, projectFor }),
    ...createOrclingHost({
      db: core.db,
      orclings: core.orclings,
      memory: core.memory,
      runs: core.runs,
      threads: core.threads,
      settings: core.settings,
      send: threadsHost.threads.send,
      planLimits: () => own.planLimits(),
      guard: guardContext(core.db, own.dataDir),
      call: (method, params) => own.call(method, params),
      inCloud: (ref) => Boolean(own.account()?.threads?.active && own.account()?.threads?.holds(ref)),
      invalidate: (keys) => own.invalidate(keys),
    }),
    pullReview: core.pullRequests.agentTools(),
    tasks: {
      ...createTasksHost({ threadService: core.threads, board: core.taskAutomation.board, reports: core.taskAutomation.reports, dataDir: own.dataDir, assertRunAvailable, online }),
      create: createTaskCreateHost({ threadService: core.threads, assertRunAvailable, online, created: () => core.taskAutomation.rules.nudge() }),
    },
    automations: {
      create: async (runId, proposal) => {
        assertRunAvailable(runId);
        const saved = await core.taskAutomation.rules.propose(runId, proposal);
        const program = saved.trigger.kind === "program" ? " Another agent is writing its program in a thread of its own; the person adds any values it needs before turning it on." : "";
        return { id: saved.id, message: `Saved "${saved.name}", switched off.${program} It starts once the person turns it on under Automations, and acts on what happens from then.` };
      },
    },
  });
}
