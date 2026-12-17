import { threadMarkMotion, turnEndFace, turnStatus, useTicking, type TurnEndFace } from "@openorc/client";
import * as Clipboard from "expo-clipboard";
import { memo, useEffect } from "react";
import { Pressable, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { Check, Copy } from "../generated/icons";
import { cn } from "../ui/cn";
import { haptic } from "../ui/haptics";
import { arrive, confirm } from "../ui/motion";
import { StateMark } from "../ui/StateMark";
import { Text } from "../ui/Text";
import { useRowState } from "./row-state";
import { FIXED_HEIGHT, type Row } from "./rows";

type EndRow = Extract<Row, { kind: "end" }>;

type CopyState = "idle" | "copied" | "failed";

const labels: Record<CopyState, string> = { idle: "Copy message", copied: "Message copied", failed: "Could not copy message" };

/**
 * The end of a turn, as the desktop's: one pill for where it stands, the turn's mark and "Working 12s" while it runs,
 * "Needs your input" while it waits on the reader, "Done in 41s" once done, swapping in place, then Copy for its reply.
 * One row, one height, from the turn's start to its end, so finishing moves nothing. On a touch screen it all stays in
 * view, as the desktop's does without hover. A turn loaded from history mounts in its final state and does not
 * animate. Copy widens just enough to say so, a fill and "Copied" in place, then gives them back.
 */
export const TurnEnd = memo(function TurnEnd({ row }: { row: EndRow }) {
  const now = useTicking(row.live);
  const face = turnEndFace(turnStatus(row, now), row.work, row.asking);
  // The state this end first showed in this view; a view the list recycles starts over for its new turn.
  const [first] = useRowState(row.key, () => face.state);
  return (
    <View className="flex-row items-center gap-2" style={{ height: FIXED_HEIGHT.end }}>
      {face.words ? <StatusPill key={face.state} face={face} arrive={face.state !== first} /> : null}
      {row.text === null ? null : <CopyReply rowKey={row.key} text={row.text} />}
    </View>
  );
});

/**
 * The pill's fill and ink by where the turn stands: amber words while it waits, red once it failed, quiet once it
 * rests, always on the pill's own fill, as the desktop's.
 */
const TINTS: Partial<Record<TurnEndFace["state"], { fill: string; ink: string }>> = {
  working: { fill: "bg-surface", ink: "text-ink-2" },
  writing: { fill: "bg-surface", ink: "text-ink-2" },
  waiting: { fill: "bg-surface", ink: "text-warn" },
  failed: { fill: "bg-surface", ink: "text-bad" },
};
const QUIET = { fill: "bg-surface", ink: "text-ink-4" };
/** Done says it finished, not that it went well: its cube stays as quiet as its words, and a stopped turn's quieter. */
const RESTING_MARKS: Partial<Record<TurnEndFace["state"], "ink-3" | "ink-4">> = { done: "ink-3", paused: "ink-4", stopped: "ink-4", no_updates: "ink-4" };

function StatusPill({ face, arrive: rise }: { face: TurnEndFace; arrive: boolean }) {
  const still = useReducedMotion();
  const { fill, ink } = TINTS[face.state] ?? QUIET;
  return (
    <Animated.View className={cn("h-control-md flex-row items-center gap-2 rounded-full pl-2.5 pr-3", fill)} style={rise && !still ? arrive : undefined}>
      <StateMark motion={threadMarkMotion(face.mark)} still={!face.live} size={16} ink={RESTING_MARKS[face.state]} />
      <Text numberOfLines={1} className={cn("text-xs leading-4 tabular-nums", ink)}>
        {face.words}
        {face.time ? <Text className="text-xs leading-4 text-ink-4"> {face.time}</Text> : null}
      </Text>
    </Animated.View>
  );
}

function CopyReply({ rowKey, text }: { rowKey: string; text: string }) {
  const [state, setState] = useRowState<CopyState>(rowKey, () => "idle");
  const still = useReducedMotion();
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state, setState]);
  const copy = () =>
    Clipboard.setStringAsync(text).then(
      () => {
        setState("copied");
        haptic.tap();
      },
      () => setState("failed"),
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={labels[state]}
      onPress={() => void copy()}
      hitSlop={8}
      className={cn("h-control-md min-w-7.5 flex-row items-center justify-center gap-1.5 rounded-full px-1.75 active:bg-surface-2", state !== "idle" && "bg-surface")}
    >
      {state === "copied" ? (
        <Animated.View style={still ? undefined : confirm}>
          <Check size={16} className="text-ink" />
        </Animated.View>
      ) : (
        <Copy size={16} className={state === "failed" ? "text-bad" : "text-ink-4"} />
      )}
      {state === "idle" ? null : (
        <Animated.View style={still ? undefined : arrive}>
          <Text className={cn("text-xs leading-4", state === "failed" ? "text-bad" : "text-ink")}>{state === "copied" ? "Copied" : "Failed"}</Text>
        </Animated.View>
      )}
    </Pressable>
  );
}
