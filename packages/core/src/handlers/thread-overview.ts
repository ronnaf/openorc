import type { Db } from "@openorc/db";
import type { ThreadOverviewRpcResults } from "@openorc/protocol";
import { conversationFolder } from "../services/conversation-folder.js";
import type { ReviewService } from "../services/review.js";
import { threadOutputs } from "../services/thread-outputs.js";
import { ThreadServers } from "../services/thread-servers.js";
import { threadAndProject } from "./context.js";
import type { Handlers } from "./types.js";

type Dependencies = {
  db: Db;
  review: Pick<ReviewService, "threadPullRequest" | "markThreadPrReady" | "mergeThreadPr">;
  invalidate: (keys: string[]) => void;
  servers?: ThreadServers;
};

/** What a thread's Overview reads beside the thread itself: its pull request on GitHub, the files it made, what it serves. */
export function createThreadOverviewHandlers({ db, review, invalidate, servers = new ThreadServers() }: Dependencies): Pick<Handlers, keyof ThreadOverviewRpcResults> {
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
    "threads.pullRequestMerge": async ({ id }) => {
      const { thread, project } = threadAndProject(db, id);
      await review.mergeThreadPr(thread, project);
      invalidate([`threadpr:${id}`]);
      return null;
    },
    "threads.outputs": async ({ id }) => threadOutputs(db, id, await folder(id)),
    "threads.servers": async ({ id }) => servers.list(await folder(id)),
    "threads.stopServer": async ({ id, pid }) => {
      await servers.stop(await folder(id), pid);
      invalidate([`servers:${id}`]);
      return null;
    },
  };
}
