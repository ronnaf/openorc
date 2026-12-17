import type { StartLine } from "@openorc/client";
import type { RpcParams, RpcResults } from "@openorc/protocol";
import { forgetThread, mutate } from "./client";
import { core } from "./rpc";
import { spaceNavigation } from "./space-navigation";

/** A completed start belongs to the captured space even if this window has since switched. */
export async function startSpaceThread(
  params: RpcParams<"threads.start">,
  launch: (params: RpcParams<"threads.start">) => Promise<RpcResults["threads.start"]>,
  spaceId: string | null,
  key: string | null,
) {
  const detached = spaceNavigation
    .getState()
    .inventory.find((space) => space.id === spaceId)
    ?.detached?.projects.some((project) => project.key === params.projectId);
  if (detached && params.hosted) throw new Error("This project isn't available in this space.");
  const result = await launch({ ...params, ...(spaceId && !detached ? { spaceId } : {}) });
  if (spaceId) spaceNavigation.getState().observe(spaceId, [result.thread], key);
  return result;
}

/**
 * How this window starts a thread on this Mac, for the space it was started in, asks after one whether the Mac holds it
 * with its first turn, and drops what it read of one the Mac refused. A start resolves once the window has drawn the thread as the Mac holds
 * it then, its first turn under way.
 */
export function macStartLine(spaceId: string | null, key: string | null): StartLine {
  return {
    launch: (params) => startSpaceThread(params, (sent) => mutate("threads.start", sent), spaceId, key),
    started: async (id) => Boolean((await core.call("threads.get", { id }))?.hasStarted),
    forget: forgetThread,
  };
}
