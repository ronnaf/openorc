import { completedToolCall, Db, LedgerWriter, listEvents, retiredTeams, runView, transcriptPage } from "@openorc/db";
import { FrameCoalescer } from "../frames.js";
import { RunService } from "../services/runs.js";
import type { Handlers } from "./types.js";
type Dependencies = {
  frames: Pick<FrameCoalescer, "flush">;
  ledger: Pick<LedgerWriter, "flush">;
  db: Db;
  runService: Pick<RunService, "isLive">;
};

export function createEventsHandlers({ frames, ledger, db, runService }: Dependencies): Pick<Handlers, "events.listForRun" | "events.page" | "events.toolOutput"> {
  return {
    "events.listForRun": ({ runId, afterSeq, limit }) => {
      if (retiredTeams.hasRun(db, runId)) return [];
      frames.flush();
      ledger.flush();
      return listEvents(db, runId, { ...(afterSeq !== undefined ? { afterSeq } : {}), limit: limit ?? -1 });
    },
    "events.page": ({ runId, threadId, fromTurn, turns }) => {
      if (retiredTeams.hasRun(db, runId)) return { events: [], fromTurn: 0, live: false };
      frames.flush();
      ledger.flush();
      // A fork shows its parent's run as it was when the fork was made, so the parent going on there isn't live for it.
      const view = runView(db, threadId, runId);
      return { ...transcriptPage(db, runId, { fromTurn, turns }, view), live: !view && runService.isLive(runId) };
    },
    "events.toolOutput": ({ runId, toolCallId }) => {
      if (retiredTeams.hasRun(db, runId)) return { output: null };
      ledger.flush();
      return { output: completedToolCall(db, runId, toolCallId)?.output ?? null };
    },
  };
}
