import { COMPACTING_CONTEXT } from "@openorc/protocol";
import { stateLabel } from "./tool-presentation.js";
import type { Block } from "./transcript.js";

/** A notice in the work, in a step's words; a failed one is a line in red that says what failed. */
export interface NoticeWords {
  text: string;
  failed: boolean;
  /** How one that never came to an end of its own was cut short: "Interrupted", "Disconnected". */
  end: string | null;
}

/** A hook by where it stands. Only one that came through ran; one cut short is named, and its end says how. */
const hookWords: Record<Extract<Block, { kind: "activity" }>["status"], (hook: string) => string> = {
  running: (hook) => `Running the ${hook} hook`,
  success: (hook) => `Ran the ${hook} hook`,
  error: (hook) => `The ${hook} hook failed`,
  cancelled: (hook) => `The ${hook} hook`,
  disconnected: (hook) => `The ${hook} hook`,
};

/**
 * An activity on a line of its own, said as a step's sentence is: "Compacted context", "The sessionStart hook
 * failed". One with a way back, such as "Rate limit reached", already names its problem.
 */
export function noticeWords(block: Extract<Block, { kind: "activity" }>): NoticeWords {
  const failed = block.status === "error";
  const end = block.status === "cancelled" || block.status === "disconnected" ? stateLabel(block.status) : null;
  const hook = /^Hook: (.+)$/.exec(block.label)?.[1];
  if (hook) return { text: hookWords[block.status](hook), failed, end };
  if (block.label === COMPACTING_CONTEXT && block.status === "success") return { text: "Compacted context", failed, end };
  return { text: failed && !block.recovery ? `${block.label} failed` : block.label, failed, end };
}
