import { useEffect, useMemo, useState } from "react";
import type { ThreadMarkKind } from "./state-marks.js";
import type { Block } from "./transcript.js";
import { receiptItems, type TurnSize } from "./work-receipt.js";
import { isSignal, workEntries } from "./work-steps.js";
import { workDuration, workParts, workTiming } from "./work-transcript.js";

/**
 * Where a turn stands, as its end says it: working with its clock, writing the reply, or done, failed or stopped.
 * `paused`: it ended short of done without failing, at a usage limit or on an ask whose answer starts the next turn.
 */
export type TurnStatus = { kind: "working" | "writing" | "done" | "paused" | "failed" | "stopped" | "no_updates"; elapsed?: number | undefined };

/**
 * A status's words and the time they read, apart, so the time can sit quieter: "Working" and "12s", "Done in" and
 * "1m 12s". A paused turn says only that it worked, since it did not finish.
 */
export function turnStatusParts({ kind, elapsed }: TurnStatus): { words: string; time: string | null } {
  const time = elapsed === undefined ? null : workDuration(elapsed);
  if (kind === "working") return { words: "Working", time };
  if (kind === "writing") return { words: "Writing", time: null };
  if (kind === "failed") return { words: "Stopped on an error", time: null };
  if (kind === "stopped") return time ? { words: "Stopped after", time } : { words: "Stopped", time: null };
  if (kind === "no_updates") return { words: "No updates", time: null };
  if (kind === "paused") return time ? { words: "Worked for", time } : { words: "", time: null };
  return time ? { words: "Done in", time } : { words: "", time: null };
}

/** What a turn waits on the reader for: leave to go on, or an answer. */
export type TurnAsk = "question" | "approval";

/** What a turn waits on the reader for, if anything: its newest unanswered ask. */
export function turnAsking(blocks: Block[]): TurnAsk | null {
  const ask = blocks.findLast((block): block is Extract<Block, { kind: "approval" }> => block.kind === "approval" && !block.decision);
  if (!ask) return null;
  return ask.approvalKind === "user_input" ? "question" : "approval";
}

/** The mark a turn ends on for each status; a running turn's is its work's, and one that stopped holds the done cube. */
const STATUS_MARKS: Record<TurnStatus["kind"], ThreadMarkKind | null> = {
  working: null,
  writing: "replying",
  done: "done",
  paused: "done",
  failed: "failed",
  stopped: "done",
  no_updates: "done",
};

/** A turn's end as its pill shows it on every screen. */
export interface TurnEndFace {
  /** Where it stands, waiting when a running turn asks the reader for something. */
  state: TurnStatus["kind"] | "waiting";
  /** The mark it leads with, moving only while the turn runs. */
  mark: ThreadMarkKind;
  live: boolean;
  words: string;
  time: string | null;
}

/**
 * A turn's end: "Working 12s" with its work's mark while it runs, "Needs your input" while it waits on the reader,
 * "Done in 41s" once done. `work` is the kind of work under way, `asking` what the turn waits on the reader for.
 */
export function turnEndFace(status: TurnStatus, work: ThreadMarkKind, asking: TurnAsk | null): TurnEndFace {
  const live = status.kind === "working" || status.kind === "writing";
  if (live && asking) return { state: "waiting", mark: asking, live, words: "Needs your input", time: null };
  return { state: status.kind, mark: STATUS_MARKS[status.kind] ?? work, live, ...turnStatusParts(status) };
}

/** The words for a status: "Working 12s", "Writing", "Stopped on an error", or "Done in 1m 12s" once done. */
export function turnStatusWords(status: TurnStatus): string {
  const { words, time } = turnStatusParts(status);
  return time ? `${words} ${time}` : words;
}

/** A clock that ticks once a second while `active`, and stands still otherwise. */
export function useTicking(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function statusKind(live: boolean, writing: boolean, outcome: string | undefined): TurnStatus["kind"] {
  if (live) return writing ? "writing" : "working";
  if (outcome === "error") return "failed";
  if (outcome === "cancelled") return "stopped";
  if (outcome === "no_updates") return "no_updates";
  if (outcome === "limited" || outcome === "parked") return "paused";
  return "done";
}

/** Where a turn stands at `now`: a live turn counts from its start, a finished one reads how long it took. */
export function turnStatus(turn: { live: boolean; writing: boolean; outcome: string | undefined; startedAt: number | undefined; durationMs: number | undefined }, now: number): TurnStatus {
  const elapsed = turn.live && turn.startedAt !== undefined ? Math.max(0, now - turn.startedAt) : turn.durationMs;
  return { kind: statusKind(turn.live, turn.writing, turn.outcome), elapsed };
}

/** The reply a finished turn's Copy copies: the last assistant message with words among what follows its work. */
export function turnReply(after: Block[]): Extract<Block, { kind: "message" }> | undefined {
  return after.findLast((block): block is Extract<Block, { kind: "message" }> => block.kind === "message" && block.role === "assistant" && Boolean(block.text));
}

/**
 * What a turn shows around its blocks: its parts (the prompt, the work, the reply), the status its end reads, the
 * receipt row that opens its work, and whether it `changed` files, which gives its work a timeline to draw.
 */
export function useTurnModel(blocks: Block[], live: boolean, taskCards: boolean | undefined, ambient: boolean, pinned: string | undefined, size: TurnSize | null = null) {
  const timing = workTiming(blocks, live);
  const parts = useMemo(() => workParts(blocks, timing.live, taskCards, ambient), [blocks, timing.live, taskCards, ambient]);
  const { steps, changed } = useMemo(() => {
    const entries = workEntries(
      parts.work.filter((block) => block.kind !== "tool" || !block.subagent),
      taskCards ?? true,
      pinned,
    );
    // While the turn runs, a wait that is over is not a step it took.
    const taken = timing.live ? entries.filter((entry) => entry.kind !== "blocks" || !entry.blocks.every(isSignal)) : entries;
    return { steps: taken.length, changed: taken.some((entry) => entry.kind === "phase" && entry.phase.sections.some((section) => section.label === "Edited")) };
  }, [parts.work, taskCards, pinned, timing.live]);
  const now = useTicking(timing.live);
  const writing = parts.after.some((block) => block.kind === "message" && block.role === "assistant" && block.streaming);
  const status = turnStatus({ ...timing, writing }, now);
  const receipt = useMemo(() => receiptItems(blocks, steps, timing.live, size), [blocks, steps, timing.live, size]);
  const reply = turnReply(parts.after);
  return { live: timing.live, parts, status, receipt, reply, changed };
}
