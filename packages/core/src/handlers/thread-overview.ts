import type { Db } from "@openorc/db";
import type { ComputerLoadRpcResults, ThreadOverviewRpcResults } from "@openorc/protocol";
import { readComputerLoad } from "../services/computer-load.js";
import { conversationFolder } from "../services/conversation-folder.js";
import type { ThreadProcess } from "../services/machine-load.js";
import type { ReviewService } from "../services/review.js";
import { threadOutputs } from "../services/thread-outputs.js";
import { serverFolders, ThreadServers } from "../services/thread-servers.js";
import { threadAndProject } from "./context.js";
import type { Handlers } from "./types.js";

type Dependencies = {
  db: Db;
  review: Pick<ReviewService, "threadPullRequest" | "markThreadPrReady" | "mergeThreadPr">;
  invalidate: (keys: string[]) => void;
  servers?: ThreadServers;
  /** Each thread's agent process on this computer now. */
  agents?: () => readonly ThreadProcess[];
};

/**
 * What a thread's Overview reads beside the thread itself: its pull request on GitHub, the files it made, what it serves.
 * What every project's servers and threads cost is found by the same read of the computer, so it is answered here too.
 */
export function createThreadOverviewHandlers({
  db,
  review,
  invalidate,
  servers = new ThreadServers(),
  agents = () => [],
}: Dependencies): Pick<Handlers, keyof ThreadOverviewRpcResults | keyof ComputerLoadRpcResults> {
  const folder = async (id: string) => (await conversationFolder(db, { kind: "thread", id })).root;
  return {
    "threads.pullRequest": async ({ id }) => {
      const { thread, project } = threadAndProject(db, id);
      const pull = await review.threadPullRequest(thread, project);
      if (pull && pull.state !== thread.prState) invalidate(["threads", `thread:${id}`]);
      return pull;
    },
    "threads.pullRequestReady": async ({ id }) => {
      const { thread, project } = threadAndProject(db, id);
      await review.markThreadPrReady(thread, project);
      invalidate([`threadpr:${id}`]);
      return null;
    },
    "threads.pullRequestMerge": async ({ id, headSha }) => {
      const { thread, project } = threadAndProject(db, id);
      await review.mergeThreadPr(thread, project, headSha);
      invalidate([`threadpr:${id}`]);
      return null;
    },
    "threads.outputs": async ({ id }) => threadOutputs(db, id, await folder(id)),
    "threads.servers": async ({ id }) => servers.list(await folder(id)),
    "threads.stopServer": async ({ id, pid }) => {
      await servers.stop(await folder(id), pid);
      invalidate([`servers:${id}`, "servers"]);
      return null;
    },
    "computer.load": async ({ projectId }) => {
      // One project's are every project's narrowed, so a server reads under the same project and thread either way.
      const load = await readComputerLoad(db, servers, agents());
      const scoped = <T extends { projectId: string }>(rows: T[]) => (projectId ? rows.filter((row) => row.projectId === projectId) : rows);
      return { servers: scoped(load.servers), threads: scoped(load.threads) };
    },
    "servers.stop": async ({ pid }) => {
      await servers.stopAcross(serverFolders(db), pid);
      invalidate(["servers"]);
      return null;
    },
  };
}
