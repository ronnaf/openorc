import type { PanelContext, ToolFacts } from "../components/panel-tools";
import { useHostedChangesReason } from "../hooks/useHostedCapabilities";
import { useRpc } from "./client";
import type { PanelTab } from "./layout";
import { everyPullRequestCounted } from "./pull-requests";
import { useSpaceRpc } from "./space-queries";

/** Where a thread's work is read: on this Mac, or from its cloud machine's record. Neither while the tool is not offered. */
type Place = "here" | "cloud" | null;

function useChangedFiles(threadId: string, place: Place): number | undefined {
  const here = useRpc("review.threadChanges", { threadId }, { enabled: place === "here" });
  const off = useHostedChangesReason(threadId, place === "cloud");
  const cloud = useRpc("hosted.review.changes", { threadId }, { enabled: place === "cloud" && off === null });
  if (place === "here") return here.data?.totals.files;
  if (!cloud.data) return undefined;
  return cloud.data.state === "recorded" ? cloud.data.totals.files : 0;
}

function useOpenPullRequests(projectId: string, enabled: boolean): number | undefined {
  const system = useRpc("system.info", {}, { enabled });
  return useSpaceRpc("pulls.counts", { projectId, ...everyPullRequestCounted }, { enabled: enabled && system.data?.gh.installed === true }).data?.open;
}

/**
 * The simulators and emulators running on this Mac. Nothing is listed while device support is off. Only the setting is
 * wanted from the status, which also probes this computer, so it is asked once and again only when the core says it changed.
 */
function useRunningDevices(enabled: boolean): number | undefined {
  const support = useRpc("devices.status", {}, { enabled, staleTime: Infinity, gcTime: Infinity });
  const on = support.data?.settings.enabled;
  const list = useRpc("devices.list", {}, { enabled: enabled && on === true });
  if (on === false) return 0;
  return list.data?.devices.filter((device) => device.state === "booted" || device.state === "booting").length;
}

/**
 * How much a thread has in its counted tools, for its New tab page: a count once read, and absent where it cannot be.
 * Only the tools the thread offers are asked about. Any other panel has no facts.
 */
export function useToolFacts(context: PanelContext, tools: readonly PanelTab[]): ToolFacts | null {
  const thread = context.kind === "thread" ? context.thread : null;
  const threadId = thread?.id ?? "";
  const offered = (tool: PanelTab) => thread !== null && tools.includes(tool);
  const where = thread?.owner?.brain === "hosted" ? "cloud" : "here";
  const place = (tool: PanelTab): Place => (offered(tool) ? where : null);
  const changes = useChangedFiles(threadId, place("changes"));
  const push = useRpc("git.threadPushState", { threadId }, { enabled: place("commits") === "here" });
  const pulls = useOpenPullRequests(context.project.id, offered("pulls"));
  const tasks = useRpc("tasks.list", { threadId }, { enabled: place("tasks") === "here" });
  const device = useRunningDevices(offered("device"));
  const canvases = useRpc("canvas.list", { projectId: context.project.id }, { enabled: offered("canvas") });
  if (!thread) return null;
  return {
    changes,
    commits: push.data?.unpushedCount,
    pulls,
    tasks: tasks.data?.filter((task) => task.status !== "archived").length,
    device,
    canvas: canvases.data?.length,
  };
}
