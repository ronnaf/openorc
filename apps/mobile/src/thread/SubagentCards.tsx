import { subagentLine, subagentStatusLabel, threadMarkMotion, useTicking, workDuration, type Block, type SubagentCard } from "@openorc/client";
import { router } from "expo-router";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useColors } from "../ui/mode";
import { arrive } from "../ui/motion";
import { useReducedMotion } from "../ui/reduced-motion";
import { DoneMark, StateMark, WorkingMark } from "../ui/StateMark";
import { Text } from "../ui/Text";
import { FoldAway, FoldBody, RowChevron, useFold } from "./fold";
import { Markdown } from "./Markdown";
import { toneLineHeight } from "./markdown-style";
import { HeldWords } from "./held-words";
import { useRowState } from "./row-state";
import { TranscriptPressable } from "./TranscriptPressable";
import { useRpcs } from "../client";

export function SubagentCards({ blocks }: { blocks: Extract<Block, { kind: "tool" }>[] }) {
  const row = blocks[0]?.id ?? "";
  const children = useRpcs(
    "threads.get",
    blocks.map((block) => ({ id: block.subagent?.threadId ?? "" })),
  );
  blocks = blocks.filter((_, index) => children[index]?.data !== null);
  // A count of agents says something while they work; once they are done only a group's own name stays.
  const running = blocks.filter((block) => block.subagent?.status === "running").length;
  const done = blocks.filter((block) => block.subagent?.status === "completed").length;
  const label = blocks[0]?.subagent?.group ?? (blocks.length > 1 && running ? `${blocks.length} agents` : null);
  const tally = [done ? `${done} done` : "", running ? `${running} working` : ""].filter(Boolean).join(" · ");
  // The head's words, kept while it folds away once every agent is done; a card that loads with them all done has none.
  // They are the row's own: a view the list hands on from another row starts from this row's words.
  const [head, setHead] = useRowState(row, () => label);
  if (label !== null && label !== head) setHead(label);
  if (!blocks.length) return null;
  return (
    // The card keeps the space below itself, so a row whose agents are gone takes none (see rows.ts).
    <View className="mb-3.5 rounded-xl bg-plane-fill px-4 py-1">
      {head ? (
        <FoldAway away={!label}>
          <View className="flex-row items-center gap-3 pb-0.5 pr-2.5 pt-3">
            <Text className="text-base text-ink-4">{head}</Text>
            {/* Where they stand, at the head's end; a new tally arrives in place of the last. */}
            {blocks.length > 1 && tally ? <Tally words={tally} /> : null}
          </View>
        </FoldAway>
      ) : null}
      {blocks.map((block, index) => (block.subagent ? <SubagentRow key={block.id} card={block.subagent} divider={index > 0} /> : null))}
    </View>
  );
}

/** An agent's state as the cube marks the threads: at work, done and still, failed, or resting. */
function SubagentMark({ status }: { status: SubagentCard["status"] }) {
  if (status === "running") return <WorkingMark kind="delegating" size={16} />;
  if (status === "completed") return <DoneMark />;
  return <StateMark motion={threadMarkMotion(status === "failed" ? "failed" : "resting")} size={16} />;
}

/**
 * A sub thread in its parent's transcript, as Home draws one: the status in a 20 pt lead, the title at reading size,
 * what kind of agent it is and its time under it (its state too, when the mark alone does not say it), and its line:
 * what it is doing while it works, then the first sentence of what it found, all on the title's column. The trailing
 * chevron opens what it was asked and what it reported in place, turning as they arrive; closing, they fade first and
 * fold after.
 */
/** How many of the agents are done and still working, in the head's quiet ink, arriving as it changes. */
function Tally({ words }: { words: string }) {
  const still = useReducedMotion();
  const [first] = useState(words);
  return (
    <Animated.View key={words} className="ml-auto" style={words === first || still ? undefined : arrive}>
      <Text className="text-base text-ink-4 tabular-nums">{words}</Text>
    </Animated.View>
  );
}

function SubagentRow({ card, divider }: { card: SubagentCard; divider: boolean }) {
  const fold = useFold(`subagent:${card.threadId}`, false);
  const working = card.status === "running";
  // The mark already says an agent works or is done; a word says only what it cannot.
  const quiet = working || card.status === "completed";
  const line = subagentLine(card);
  const now = useTicking(working);
  const colors = useColors();
  return (
    <View style={divider ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors["line-strong"] } : undefined}>
      <View className="flex-row">
        <TranscriptPressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${card.title}`}
          onPress={() => router.push({ pathname: "/thread/[id]", params: { id: card.threadId } })}
          className="min-h-touch min-w-0 flex-1 flex-row gap-3 py-2.5 active:opacity-60"
        >
          <View className="h-5.5 w-5 items-center justify-center">
            <SubagentMark status={card.status} />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text numberOfLines={1} className="text-lg">
              {card.title}
            </Text>
            <Text className="text-detail text-ink-4 tabular-nums">
              {[card.agentType, quiet ? null : subagentStatusLabel[card.status], workDuration((card.endedAt ?? now) - card.startedAt)].filter(Boolean).join(" · ")}
            </Text>
          </View>
        </TranscriptPressable>
        <TranscriptPressable
          accessibilityRole="button"
          accessibilityLabel={`Details for ${card.title}`}
          accessibilityState={{ expanded: fold.shown }}
          onPress={fold.toggle}
          // On the title's line, as Home's disclosures are.
          className="-mr-2.5 -mt-px size-touch items-center justify-center self-start rounded-full active:bg-key"
        >
          <RowChevron open={fold.shown} />
        </TranscriptPressable>
      </View>
      {/* Under its meta at the meta's own gap, past the chevron's column. Opened, the whole report says what it would. */}
      {line && !fold.open ? (
        <Text numberOfLines={1} className="-mt-2 pb-2.5 pl-8 text-detail text-ink-4">
          {line}
        </Text>
      ) : null}
      {fold.open ? (
        <FoldBody fold={fold} className="gap-3.5 pb-3.5 pl-8">
          <AgentDetail card={card} />
        </FoldBody>
      ) : null}
    </View>
  );
}

/**
 * What the agent was asked and what it reported, each as the Markdown it was written in under a quiet word, the brief
 * in the quieter ink, as the desktop's card shows them. A long brief fades into the button that shows the rest.
 */
function AgentDetail({ card }: { card: SubagentCard }) {
  const brief = card.prompt?.trim() ?? "";
  if (!brief && !card.result) return <Text className="text-base text-ink-3">{subagentStatusLabel[card.status]}</Text>;
  return (
    <>
      {brief ? (
        <Said label="Asked">
          <HeldWords id={`brief:${card.threadId}`} lines={7} lineHeight={toneLineHeight("brief")} on="plane-fill" more="Show the whole brief">
            <Markdown text={brief} streaming={false} tone="brief" />
          </HeldWords>
        </Said>
      ) : null}
      {card.result ? (
        <Said label="Reported">
          <Markdown text={card.result} streaming={false} tone="report" />
        </Said>
      ) : null}
    </>
  );
}

function Said({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View className="gap-1">
      <Text className="text-xs text-ink-4">{label}</Text>
      {children}
    </View>
  );
}
