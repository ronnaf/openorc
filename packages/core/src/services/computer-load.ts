import { retiredTeams, threads, type Db } from "@openorc/db";
import type { ComputerLoad, LocalThread } from "@openorc/protocol";
import { shareOfProcessor } from "../devices/process-tree.js";
import { threadCosts, type ThreadProcess } from "./machine-load.js";
import { serverFolders, type ThreadServers } from "./thread-servers.js";

/**
 * What the listed projects' servers and the threads of `agents` cost this computer now, from one read of it. A thread
 * is told with its agent and every command the agent runs; a server it started is told with the servers, so no cost is
 * told twice. A thread's share of the processor is told as a server's is: of every core.
 */
export async function readComputerLoad(db: Db, servers: ThreadServers, agents: readonly ThreadProcess[]): Promise<ComputerLoad> {
  const { servers: listed, beside } = await servers.readAcross(serverFolders(db), { sharesNow: true });
  const loads: LocalThread[] = [];
  for (const [threadId, cost] of threadCosts(beside, agents)) {
    const thread = threads.get(db, threadId);
    if (!thread || retiredTeams.isHidden(db, threadId)) continue;
    const jobs = cost.jobs.map(({ name, runningSeconds }) => ({ name, runningSeconds }));
    loads.push({ threadId, projectId: thread.projectId, cpuPercent: shareOfProcessor(cost.cpuPercent, servers.cores), memoryBytes: cost.memoryBytes, jobs });
  }
  return { servers: listed, threads: loads.sort((left, right) => right.memoryBytes - left.memoryBytes) };
}
