import {
  firstThought,
  liveHeadline,
  receiptItems,
  rolledLines,
  stepLines,
  stepRows,
  stepSentence,
  stepThoughts,
  stepTitle,
  stepWaiting,
  workDuration,
  workEntries,
  workMarkKind,
  workObjects,
  type ActLine,
  type Block,
  type LiveHeadline,
  type PlanItem,
  type ReceiptItem,
  type RolledLines,
  type StepSentence,
  type StepThoughts,
  type WorkEntry,
  type WorkPhase,
} from "@openorc/client";
import { memo, useCallback, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { Check, FileDiff, GitPullRequest, Globe, Lightbulb, ListOrdered, Terminal, Upload, WorkDelegate, X } from "../generated/icons";
import { cn } from "../ui/cn";
import { CodeWords } from "../ui/CodeWords";
import type { IconProps } from "../ui/icon";
import { useColors } from "../ui/mode";
import { arrive } from "../ui/motion";
import { HeadFade } from "../ui/ScrollFade";
import { WorkingMark } from "../ui/StateMark";
import { SweepText } from "../ui/SweepText";
import { Text } from "../ui/Text";
import { client } from "../client";
import { useRunRead } from "../run-read";
import { FoldBody, FoldPart, RowChevron, useFold, type Fold } from "./fold";
import { LineRow, ToolRow } from "./lines";
import { Markdown } from "./Markdown";
import { TranscriptPressable, WorkChoice } from "./TranscriptPressable";
import type { Row } from "./rows";
import { keepPhases, phaseDetail } from "./work-entries";
import { ActivityRow, ThinkingRow } from "./tools";

type WorkRowProps = Extract<Row, { kind: "work" }>;

/** As on the Mac: a pull request reads as one, a push or a commit as sending, a failure as a cross, steps as a list. */
function receiptIcon(item: ReceiptItem): ComponentType<IconProps> {
  if (item.failed) return X;
  if (item.kind === "git") return item.label.startsWith("#") ? GitPullRequest : Upload;
  // Steps keep their list, live or done: a check means what passed.
  if (item.kind === "steps") return ListOrdered;
  return { thought: Lightbulb, check: Terminal, tests: Check, changes: FileDiff, agents: WorkDelegate, sources: Globe }[item.kind];
}
/** The phone's column holds one line of results: a thought, the one item that is not a result, gives way to them. */
const phoneReceipt = (items: ReceiptItem[]) => (items.length > 1 ? items.filter((item) => item.kind !== "thought") : items);

/** A part of the work arriving while the turn runs rises in; one loaded from history is simply there. */
function useArriving(live: boolean): boolean {
  const still = useReducedMotion();
  return useRef(live).current && !still;
}

/** What a step shows beside its lines: a call as its lines, a thought or an activity as its own row. */
function Blocks({ blocks, runId }: { blocks: Block[]; runId: string }) {
  return (
    <View className="gap-1">
      {blocks.map((block) => {
        switch (block.kind) {
          case "tool":
            return <ToolRow key={block.id} block={block} runId={runId} />;
          case "thinking":
            return <ThinkingRow key={block.id} block={block} />;
          case "activity":
            return <ActivityRow key={block.id} block={block} runId={runId} />;
          case "message":
            return (
              <Text key={block.id} prose className="leading-5.5 text-ink-3">
                {block.text}
              </Text>
            );
          default:
            return null;
        }
      })}
    </View>
  );
}

/** What is happening now, in ink, arriving afresh as it changes; the turn's end below keeps the time. */
function LiveWords({ headline }: { headline: LiveHeadline }) {
  const still = useReducedMotion();
  // A thought with words says more than "Thinking" does.
  const words = headline.thought ?? headline.label;
  return (
    <Animated.View key={words} className="min-w-0 flex-shrink" style={still ? undefined : arrive}>
      <Text numberOfLines={1}>{words}</Text>
    </Animated.View>
  );
}

/** How much of a thought being written is set: its newest words, from the start of a word, more than its room shows. */
const THOUGHT = 220;
function newest(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= THOUGHT ? flat : `…${flat.slice(flat.indexOf(" ", flat.length - THOUGHT) + 1)}`;
}

/** A thought's room as it is written: its newest lines, whole ones, as many as this at the reader's text size. */
const THOUGHT_LINES = 3;
const LINE = 22;

/**
 * A thought as it is written, as the desktop's: its newest words sit at the bottom of a room whole lines tall, so the
 * top never cuts a line through, and once older lines run off the top they fade out there. The room clips as a scroll
 * view does, since Yoga lays out what a hidden view holds within its height (see `FoldBody`).
 */
function LiveThought({ text }: { text: string }) {
  const room = THOUGHT_LINES * LINE * useWindowDimensions().fontScale;
  const [over, setOver] = useState(false);
  return (
    // It hangs closer under the line than the next row would sit, as the line's own words.
    <View className="-mt-1 mb-1 ml-6.5 justify-end" style={{ maxHeight: room, overflow: "scroll" }}>
      <Text prose className="leading-5.5 text-ink-3" onLayout={(event) => setOver(event.nativeEvent.layout.height > room + 1)}>
        {newest(text)}
      </Text>
      {over ? <HeadFade /> : null}
    </View>
  );
}

/**
 * What the turn is doing between its calls, as a line that moves: its words shimmer, and the turn's end below keeps
 * the time. A thought no step shows has its newest lines under it as they are written.
 */
function LiveLine({ headline }: { headline: LiveHeadline }) {
  const { thinking, aside } = headline;
  return (
    <View accessibilityRole="text">
      <View className="min-h-touch flex-row items-center gap-2.5">
        {thinking ? <Lightbulb size={16} className="text-ink-4" /> : <WorkingMark size={14} />}
        <SweepText text={thinking ? "Thinking" : headline.label} className="flex-1 text-ink-2" ink="line" sweeping />
      </View>
      {aside ? <LiveThought text={aside} /> : null}
    </View>
  );
}

/** A phase's words; the live phase reads them from the run as they arrive (see `phaseDetail`). */
function PhaseDetail({ phase, live, runId }: { phase: WorkPhase; live: boolean; runId: string }) {
  const detail = useRunRead(client.runs, (runs) => (live ? phaseDetail(runs, runId, phase) : phase.detail), live);
  return detail ? (
    <Text prose className="leading-5.5 text-prose-ink">
      <CodeWords text={detail} />
    </Text>
  ) : null;
}

/** A step's thoughts as one line, the first of them said in its own words; tapping it shows them in full. `outlined` sets it as the first row of a finished step's outline. */
function Thoughts({ id, thoughts, outlined }: { id: string; thoughts: StepThoughts; outlined: boolean }) {
  const fold = useFold(`thoughts:${id}`, false);
  const paragraphs = thoughts.texts.flatMap((text) => text.split(/\n\s*\n/)).filter((paragraph) => paragraph.trim());
  if (!thoughts.titled.length && !paragraphs.length) return null;
  return (
    <View>
      <TranscriptPressable
        accessibilityRole="button"
        accessibilityState={{ expanded: fold.shown }}
        onPress={fold.toggle}
        className={cn("min-h-touch flex-row items-center gap-2.5 active:bg-surface-2", outlined ? "px-4" : "-mx-2 rounded-xl px-2")}
      >
        {outlined ? null : <Lightbulb size={16} className="text-ink-4" />}
        <Text numberOfLines={1} className="min-w-0 flex-1 text-ink-2">
          <Text className="text-ink-4">Thought </Text>
          <CodeWords text={firstThought(thoughts)} />
        </Text>
        {thoughts.took >= 1000 ? <Text className="text-xs text-ink-4 tabular-nums">{workDuration(thoughts.took)}</Text> : null}
        <RowChevron open={fold.shown} />
      </TranscriptPressable>
      {fold.open ? (
        <FoldBody fold={fold} className={cn("gap-2 pb-2", outlined ? "px-4 pb-3" : "pl-6.5")}>
          {thoughts.titled.map((thought, index) => (
            <Text key={index} prose className="leading-5.5 text-ink-3">
              <Text prose className="text-ink-2">
                {thought.title}
              </Text>
              {thought.body ? ` ${thought.body}` : null}
            </Text>
          ))}
          {paragraphs.map((paragraph, index) => (
            <Text key={`text-${index}`} prose className="leading-5.5 text-ink-3">
              {paragraph}
            </Text>
          ))}
        </FoldBody>
      ) : null}
    </View>
  );
}

/** Whether a step's thoughts have anything to show. */
const thought = ({ titled, texts }: StepThoughts) => titled.length > 0 || texts.length > 0;

/** How many of a running step's lines stay in view; the ones before fold into a sentence. */
const KEPT = 3;

/**
 * Lines as one quiet sentence of what they did, its failures in red; tapping it opens the lines. The chevron ends
 * the sentence, kept with its last words when it wraps.
 */
function SentenceRow({ sentence, open, onToggle, className }: { sentence: StepSentence; open: boolean; onToggle: () => void; className?: string }) {
  return (
    <TranscriptPressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onToggle} hitSlop={4} className={cn("py-2 active:opacity-60", className)}>
      <Text className={cn("text-sm leading-5 text-ink-4", open && "text-ink-2")}>
        {sentence.text}
        {sentence.failed ? ", " : null}
        {sentence.failed ? <Text className="text-sm leading-5 text-bad">{sentence.failed}</Text> : null}
        {/* A no-break space keeps the chevron with the last word. */}
        {"\u00a0"}
        <RowChevron open={open} />
      </Text>
    </TranscriptPressable>
  );
}

/**
 * A step's lines: its thoughts, then a line for each thing it did; while it runs, the earlier ones fold into a sentence
 * above its newest. Opened from its sentence, they are `outlined`: rows in one outline, a hairline between each. A
 * finished step's one line is `said`: it reads as the sentence a step of more lines shows.
 */
function StepLines({
  id,
  lines,
  rolled,
  thoughts,
  outlined,
  said,
  runId,
}: {
  id: string;
  lines: ActLine[];
  rolled: RolledLines | null;
  thoughts: StepThoughts;
  outlined: boolean;
  said: boolean;
  runId: string;
}) {
  const earlier = useFold(`earlier:${id}`, false);
  const line = (each: ActLine) => <LineRow key={each.object.id} line={each} runId={runId} said={said} />;
  if (outlined)
    return (
      <View className="mt-1.5 overflow-hidden rounded-xl border border-line">
        <FoldPart at={0}>
          <Thoughts id={id} thoughts={thoughts} outlined />
        </FoldPart>
        {lines.map((each, index) => (
          <FoldPart key={each.object.id} at={index + (thought(thoughts) ? 1 : 0)}>
            <LineRow line={each} runId={runId} outlined divided={index > 0 || thought(thoughts)} />
          </FoldPart>
        ))}
      </View>
    );
  if (!rolled)
    return (
      <View>
        <Thoughts id={id} thoughts={thoughts} outlined={false} />
        {lines.map(line)}
      </View>
    );
  return (
    <View>
      <SentenceRow sentence={rolled.sentence} open={earlier.shown} onToggle={earlier.toggle} />
      {earlier.open ? (
        <FoldBody fold={earlier}>
          <Thoughts id={id} thoughts={thoughts} outlined={false} />
          {rolled.lines.map(line)}
        </FoldBody>
      ) : null}
      {rolled.kept.map(line)}
    </View>
  );
}

/** What the agent said about a step, in its own words. */
const stepSaid = (phase: WorkPhase) => (phase.narration?.kind === "message" ? phase.narration : null);

/** Whether a step shows nothing over its lines: no words of the agent's, no name of its own, nothing more said. */
const unheaded = (phase: WorkPhase) => !stepSaid(phase) && phase.origin === "summary" && !phase.detail;

/**
 * What leads a step: what the agent said about it in full, or else its name. A step named after its calls has its
 * sentence, or its one line, for a name; one the agent named reads as a heading, and a sentence it said before the
 * step in the reply's ink.
 */
function StepHead({ phase, title }: { phase: WorkPhase; title: string }) {
  const said = stepSaid(phase);
  if (said) return <Markdown text={said.text} streaming={said.streaming} />;
  if (phase.origin === "summary") return null;
  return (
    <Text prose className={cn("pb-0.5 text-prose", phase.origin === "narration" && "text-prose-ink")}>
      <CodeWords text={title} size="prose" />
    </Text>
  );
}

/**
 * A finished step's lines behind the one sentence that opens them. `raised`: a first step that is only its sentence
 * starts where a title would, under the receipt.
 */
function FoldedLines({ sentence, fold, raised, children }: { sentence: StepSentence; fold: Fold; raised: boolean; children: ReactNode }) {
  return (
    <>
      <SentenceRow sentence={sentence} open={fold.shown} onToggle={fold.toggle} className={cn(raised && "-mt-2")} />
      {fold.open ? (
        <FoldBody fold={fold} stagger>
          {children}
        </FoldBody>
      ) : null}
    </>
  );
}

/**
 * One step, as writing on the thread's own ground: what the agent said about it in full, or else its name, then a
 * line for each thing it did. A finished step with more than one line folds them into one quiet sentence that opens
 * them; while it runs its lines arrive, and a line that moves says what it is waiting on.
 */
const Step = memo(function Step({
  phase,
  headline,
  runId,
  live,
  turn,
  first,
}: {
  phase: WorkPhase;
  headline: LiveHeadline | null;
  runId: string;
  live: boolean;
  turn: Block[] | undefined;
  first: boolean;
}) {
  const running = headline !== null;
  const objects = useMemo(() => workObjects(phase.blocks, turn ?? phase.blocks, live), [phase.blocks, turn, live]);
  const lines = useMemo(() => stepLines(phase, objects), [phase, objects]);
  const thoughts = useMemo(() => stepThoughts(phase), [phase]);
  const { rows, alone } = useMemo(() => stepRows(phase, objects), [phase, objects]);
  // A single line already says what the step did; more fold into one sentence once the step is done.
  const sentence = useMemo(() => (lines.length + Number(thought(thoughts)) > 1 ? stepSentence(objects) : null), [lines.length, thoughts, objects]);
  // A step the turn has moved on from folds once nothing of its own still runs: its sentence says what is over.
  const folds = sentence !== null && !running && !objects.some((object) => object.state === "running");
  // While it runs, the lines before its newest few fold into a sentence of their own.
  const rolled = useMemo(() => (running ? rolledLines(lines, objects, KEPT) : null), [running, lines, objects]);
  // What the reader chose stays; until then a finished step is folded.
  const fold = useFold(`phase:${phase.id}`, false);
  const arriving = useArriving(live);
  const title = stepTitle(phase, objects);
  const wait = stepWaiting(headline, title, objects);
  const body = <StepLines id={phase.id} lines={lines} rolled={rolled} thoughts={thoughts} outlined={folds} said={!running && lines.length === 1 && !thought(thoughts)} runId={runId} />;
  return (
    // The first step sits under the receipt's own space, so the receipt reads with the work it opens. The rest start
    // the same space below the step before, whether the agent's words or a title lead them.
    <Animated.View style={arriving ? arrive : undefined} className={cn(!first && "pt-4")}>
      <StepHead phase={phase} title={title} />
      <PhaseDetail phase={phase} live={running} runId={runId} />
      {folds ? (
        <FoldedLines sentence={sentence} fold={fold} raised={first && unheaded(phase)}>
          {body}
        </FoldedLines>
      ) : (
        body
      )}
      {rows.length ? <Blocks blocks={rows} runId={runId} /> : null}
      {alone.length ? <Blocks blocks={alone} runId={runId} /> : null}
      {wait ? <LiveLine headline={wait} /> : null}
    </Animated.View>
  );
});

/** Where a plan's step stands: the one it is on while the turn runs, finished, or still ahead. */
type PlanState = "now" | "done" | "ahead";

const planStates: Record<PlanItem["status"], (live: boolean) => PlanState> = {
  completed: () => "done",
  in_progress: (live) => (live ? "now" : "ahead"),
  pending: () => "ahead",
};

/** A plan's step as the desktop marks it: a check once done, the cube at work on the one under way, a ring for those ahead. */
function PlanMark({ state }: { state: PlanState }) {
  const colors = useColors();
  if (state === "now") return <WorkingMark />;
  return (
    <View className="size-4 items-center justify-center">
      {state === "done" ? <Check size={14} className="text-ink-3" /> : <View className="size-3 rounded-full" style={{ borderWidth: 1.5, borderColor: colors["ink-4"] }} />}
    </View>
  );
}

/** Where a plan's step stands, read out before its words: its mark alone says it only to the eye. */
const PLAN_SAID: Record<PlanState, string> = { now: "In progress", done: "Done", ahead: "Not started" };

/** The agent's plan as a quiet checklist whose marks say where it stands, the step it is on in ink. */
function Plan({ items, live }: { items: PlanItem[]; live: boolean }) {
  return (
    <View className="rounded-xl bg-plane-fill px-3.5 py-2">
      {items.map((item, index) => {
        const state = planStates[item.status](live);
        return (
          <View key={index} accessible accessibilityLabel={`${PLAN_SAID[state]}: ${item.text}`} className="min-h-control-md flex-row items-center gap-3">
            <PlanMark state={state} />
            <Text className={cn("min-w-0 flex-1 text-ink-2", state === "now" && "text-ink", state === "done" && "text-ink-3")}>
              <CodeWords text={item.text} />
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/** The turn's work as writing: each step and what it did, a line each, and the agent's plan where it made one. */
function Steps({ entries, headline, live, runId, turn }: { entries: WorkEntry[]; headline: LiveHeadline | null; live: boolean; runId: string; turn: Block[] }) {
  return (
    <View>
      {entries.map((entry, index) => {
        if (entry.kind === "phase") {
          const current = headline?.entryId === entry.phase.id ? headline : null;
          // Only the live step reads the rest of the turn (a test run's earlier count), so finished steps hold still while it streams.
          return (
            <FoldPart key={entry.phase.id} at={index}>
              <Step phase={entry.phase} headline={current} runId={runId} live={live} turn={current ? turn : undefined} first={index === 0} />
            </FoldPart>
          );
        }
        return (
          <FoldPart key={entry.id} at={index}>
            {entry.kind === "plan" ? <Plan items={entry.items} live={live} /> : <Blocks blocks={entry.blocks} runId={runId} />}
          </FoldPart>
        );
      })}
      {headline && !headline.entryId ? <LiveLine headline={headline} /> : null}
    </View>
  );
}

/**
 * What a turn's work came to, as one quiet row of icons and words under its head, and the work itself behind it:
 * open while the turn runs, folded once it is done, unless the reader chose. Folded and live, one line says what
 * the agent is doing now.
 */
export const WorkRow = memo(function WorkRow({ row }: { row: WorkRowProps }) {
  const phases = useRef(new Map<string, WorkPhase>());
  const entries = useMemo(() => keepPhases(workEntries(row.work), phases.current), [row.work]);
  // What the receipt counts: the work and the agents the turn sent out, whose cards follow the work.
  const counted = useMemo(() => (row.agents.length ? [...row.work, ...row.agents] : row.work), [row.work, row.agents]);
  const steps = useMemo(
    () => workEntries(counted.filter((block) => block.kind !== "tool" || !block.subagent)).length + counted.filter((block) => block.kind === "tool" && block.subagent).length,
    [counted],
  );
  const receipt = useMemo(() => phoneReceipt(receiptItems(counted, steps, row.live)), [counted, steps, row.live]);
  const fold = useFold(`work:${row.turnId}`, row.live);
  const { open, setOpen } = fold;
  // A press inside the open work records the reader's choice, so the card stays open when the turn ends.
  const keepOpen = useCallback(() => setOpen(true), [setOpen]);
  const now = row.now && row.now !== "reply" ? [row.now] : [];
  const headline = row.live && row.now !== "reply" ? liveHeadline(entries, now) : null;
  // Nothing done yet to sum up, as while a turn's only step still runs: the step shows, under no empty summary line.
  if (row.live && !receipt.length)
    return (
      <View className="py-3.5">
        <WorkChoice.Provider value={keepOpen}>
          <Steps entries={entries} headline={headline} live={row.live} runId={row.runId} turn={row.work} />
        </WorkChoice.Provider>
      </View>
    );
  return (
    <View>
      <TranscriptPressable
        accessibilityRole="button"
        accessibilityState={{ expanded: fold.shown }}
        accessibilityLabel={receipt.map((item) => item.label).join(", ") || "Work"}
        onPress={fold.toggle}
        className="-mx-2 min-h-touch flex-row flex-wrap items-center gap-x-4 gap-y-2 self-start px-2 py-3.5 active:opacity-60"
      >
        {receipt.map((item, index) => {
          const Icon = receiptIcon(item);
          return (
            <View key={item.kind} className="flex-row items-center gap-1.5">
              <Icon size={14} className={item.failed ? "text-bad" : "text-ink-4"} />
              <Text className={cn("text-xs leading-4 text-ink-4 tabular-nums", item.failed && "text-bad")}>{item.label}</Text>
              {/* The chevron stays with the last item's words, as the desktop's does, and wraps with them. */}
              {index === receipt.length - 1 ? <RowChevron open={fold.shown} /> : null}
            </View>
          );
        })}
        {receipt.length ? null : <RowChevron open={fold.shown} />}
      </TranscriptPressable>
      {/* The row keeps the space under what it shows, as the receipt alone does under its line (see rows.ts). */}
      {open ? (
        <FoldBody fold={fold} className="pb-3.5" stagger>
          <WorkChoice.Provider value={keepOpen}>
            <Steps entries={entries} headline={headline} live={row.live} runId={row.runId} turn={row.work} />
          </WorkChoice.Provider>
        </FoldBody>
      ) : null}
      {!open && headline ? (
        <View className="pb-3.5">
          <View accessibilityRole="text" className="min-h-control-md flex-row items-center gap-2">
            <WorkingMark kind={workMarkKind(now[0])} />
            <LiveWords headline={headline} />
          </View>
        </View>
      ) : null}
    </View>
  );
});
