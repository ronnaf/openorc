import { z } from "zod";
import { HarnessId } from "./harness.js";

export interface AgentUpdate {
  id: HarnessId;
  installedVersion: string | null;
  latestVersion: string | null;
  /** `broken`: installed but fails to start, so a reinstall is the remedy. */
  status: "not_installed" | "unchecked" | "current" | "available" | "broken" | "checking" | "updating" | "reinstalling" | "error";
  method: string;
  /** OpenOrc can run the update, or the reinstall for a broken installation, itself. */
  canUpdate: boolean;
  message: string | null;
  checkedAt: number | null;
}

export interface AgentUpdates {
  agents: AgentUpdate[];
  checking: boolean;
  updating: boolean;
  automatic: boolean;
  dismissed: string | null;
}

/** A dismissal belongs to these releases, not to every future update. */
export function agentUpdateNoticeKey(agents: readonly AgentUpdate[]): string {
  return agents
    .filter((row) => row.status === "available")
    .map((row) => `${row.id}:${row.latestVersion}`)
    .sort()
    .join("|");
}

export const agentUpdateRpcParams = {
  "agents.updates.get": z.object({}),
  "agents.updates.check": z.object({}),
  "agents.updates.install": z.object({ ids: z.array(HarnessId).min(1).max(HarnessId.options.length) }).strict(),
  "agents.updates.cancel": z.object({}),
  "agents.updates.configure": z.object({ automatic: z.boolean().optional(), dismissed: z.string().max(300).optional() }).strict(),
};

export interface AgentUpdateRpcResults {
  "agents.updates.get": AgentUpdates;
  "agents.updates.check": AgentUpdates;
  "agents.updates.install": AgentUpdates;
  "agents.updates.cancel": AgentUpdates;
  "agents.updates.configure": AgentUpdates;
}
