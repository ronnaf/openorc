import {
  actLines,
  activityIdOf,
  lineCall,
  lineEnd,
  lineMark,
  lineOpens,
  lineState,
  lineWords,
  workObjects,
  type ActLine,
  type ImageObject,
  type LineMark,
  type LineResult,
  type LineWords,
  type WorkChip,
  type WorkObject,
} from "@openorc/client";
import { memo, useMemo, type ComponentType, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Brain, FileText, Folder, GitBranch, Globe, Hammer, Image, Search, Terminal, WorkDelegate } from "../generated/icons";
import { cn } from "../ui/cn";
import { CodeWords } from "../ui/CodeWords";
import type { IconProps } from "../ui/icon";
import { WorkingMark } from "../ui/StateMark";
import { Text } from "../ui/Text";
import { FoldBody, RowChevron, useFold, type Fold } from "./fold";
import { ImageTile } from "./images";
import { openLine } from "./open-sheet";
import { PlainToolRow, toolIcons, type ToolBlock } from "./tools";
import { TranscriptPressable } from "./TranscriptPressable";

const chipIcons: Record<WorkChip["kind"], ComponentType<IconProps>> = {
  file: FileText,
  edit: FileText,
  folder: Folder,
  query: Search,
  command: Terminal,
  intent: Terminal,
  web: Globe,
  tool: Hammer,
  agent: WorkDelegate,
  memory: Brain,
};
const markIcons = { git: GitBranch, run: Terminal, image: Image, unnamed: FileText };

/** The mark at a line's start: what kind of thing it is, as the desktop's line shows. */
export function Mark({ object }: { object: WorkObject }) {
  const Icon = markIcon(lineMark(object));
  return <Icon size={16} className="text-ink-4" />;
}

function markIcon(mark: LineMark): ComponentType<IconProps> {
  if (mark.kind === "chip") return chipIcons[mark.chip.kind];
  return mark.kind === "tool" ? toolIcons[mark.icon] : markIcons[mark.kind];
}

/** How a line came out, at its end: still going, an edit's size, or a few words. */
export function End({ result }: { result: LineResult }) {
  if (!result) return null;
  if (result.kind === "running")
    return (
      <>
        {result.since ? <Text className="text-xs text-ink-4 tabular-nums">{result.since}</Text> : null}
        <WorkingMark size={14} />
      </>
    );
  if (result.kind === "words") return <Text className={cn("text-xs tabular-nums", result.bad ? "text-bad" : "text-ink-4")}>{result.text}</Text>;
  return (
    <>
      {result.created ? <Text className="text-xs text-ink-4">New</Text> : null}
      {result.added || result.removed ? (
        <View className="flex-row gap-1.5">
          {result.added ? <Text className="text-xs text-ok tabular-nums">+{result.added}</Text> : null}
          {result.removed ? <Text className="text-xs text-bad tabular-nums">−{result.removed}</Text> : null}
        </View>
      ) : null}
    </>
  );
}

/** The pictures a line viewed. They have no call for the sheet to read, so they open under their line. */
const viewed = ({ object }: ActLine) => (object.kind === "image" && lineOpens(object) ? object : null);

/**
 * One thing a step did, on its own line: its mark, what was done and to what, and how it came out. Tapping it opens
 * the thing in the sheet, drawn as what it is. A line that folds several, such as searches done back to back, opens
 * to a line each in place, and one that viewed pictures to those pictures. `outlined` sets the line as a row of a
 * finished step's outline, which groups its rows, so they take no mark and end on the chevron; `divided` draws the
 * hairline over a row that follows another. `said` reads a finished step's one line as the quiet sentence a step of
 * more lines shows. Outside the outline the chevron follows the words, as a sentence's does.
 */
export const LineRow = memo(function LineRow({
  line,
  runId,
  outlined = false,
  divided = false,
  said = false,
}: {
  line: ActLine;
  runId: string;
  outlined?: boolean;
  divided?: boolean;
  said?: boolean;
}) {
  const words = lineWords(line);
  const inPlace = line.group.length > 0 || viewed(line) !== null;
  const opens = inPlace || lineCall(line.object) !== undefined;
  const fold = useFold(`line:${line.object.id}`, false);
  return (
    // Rows split by the screen's thinnest line, as the app's other rows are.
    <View className={cn(divided && "border-line")} style={divided ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}>
      <TranscriptPressable
        accessibilityRole="button"
        accessibilityLabel={[words.verb, words.name].filter(Boolean).join(" ")}
        accessibilityState={inPlace ? { expanded: fold.shown } : undefined}
        disabled={!opens}
        onPress={() => (inPlace ? fold.toggle() : openLine(line, runId))}
        hitSlop={said ? 4 : undefined}
        className={cn(
          "flex-row items-center gap-2.5",
          outlined && "min-h-touch px-4 active:bg-surface-2",
          said && "py-2 active:opacity-60",
          !outlined && !said && "-mx-2 min-h-touch rounded-xl px-2 active:bg-surface-2",
        )}
      >
        <Face line={line} words={words} outlined={outlined} said={said} chevron={opens ? <RowChevron open={inPlace ? fold.shown : undefined} /> : null} />
      </TranscriptPressable>
      <Under line={line} fold={fold} runId={runId} outlined={outlined} said={said} />
    </View>
  );
});

/** A line's words: the quiet verb, then the thing in ink, a command as it was written. */
function Words({ words, running, outlined, said }: { words: LineWords; running: boolean; outlined: boolean; said: boolean }) {
  return (
    <Text numberOfLines={1} className={cn("min-w-0 text-ink-2", outlined ? "flex-1" : "shrink", running && "text-ink", said && "text-sm leading-5 text-ink-4", words.code && "font-mono text-xs")}>
      {/* A nested Text takes the interface's own size and ink, so a said line's verb states its own. */}
      {words.verb ? <Text className={cn("text-ink-4", said && "text-sm leading-5")}>{`${words.verb} `}</Text> : null}
      {words.code ? words.name : <CodeWords text={words.name} size={said ? "sm" : "base"} />}
    </Text>
  );
}

/**
 * What a line shows across its row: its mark, its words, how it came out and its chevron. A row of an outline ends on
 * the chevron; elsewhere the chevron follows the words and the end keeps to the far side.
 */
function Face({ line, words, outlined, said, chevron }: { line: ActLine; words: LineWords; outlined: boolean; said: boolean; chevron: ReactNode }) {
  const end = lineEnd(line);
  const text = <Words words={words} running={lineState(line) === "running"} outlined={outlined} said={said} />;
  const ends = (
    <>
      {end.times ? <Text className="text-xs text-ink-4 tabular-nums">{end.times}</Text> : null}
      <End result={end.result} />
    </>
  );
  return (
    <>
      {outlined || said ? null : <Mark object={line.object} />}
      {outlined ? (
        <>
          {text}
          {ends}
          {chevron}
        </>
      ) : (
        <>
          <View className="min-w-0 shrink flex-row items-center gap-1">
            {text}
            {chevron}
          </View>
          <View className="ml-auto flex-row items-center gap-2.5">{ends}</View>
        </>
      )}
    </>
  );
}

/** What a line opens to under itself: the lines folded into it, or the pictures it viewed. */
function Under({ line, ...at }: { line: ActLine; fold: Fold; runId: string; outlined: boolean; said: boolean }) {
  const pictures = viewed(line);
  if (line.group.length) return <Group lines={line.group} {...at} />;
  return pictures ? <Pictures image={pictures} {...at} /> : null;
}

/** What a line that folds several opens to: a line each, in place under it. */
function Group({ lines, fold, runId, outlined, said }: { lines: ActLine[]; fold: Fold; runId: string; outlined: boolean; said: boolean }) {
  if (!fold.open) return null;
  return (
    <FoldBody fold={fold} className={cn(outlined ? "px-4 pb-1" : !said && "pl-6.5")}>
      {lines.map((each) => (
        <LineRow key={each.object.id} line={each} runId={runId} />
      ))}
    </FoldBody>
  );
}

/**
 * The pictures a line looked at, under it: one at the column's width, several as thumbnails side by side; each opens
 * whole. A picture's file stays on the Mac and comes by the activity that recorded the look.
 */
function Pictures({ image, fold, runId, outlined, said }: { image: ImageObject; fold: Fold; runId: string; outlined: boolean; said: boolean }) {
  if (!fold.open) return null;
  const rows = image.rows.filter((row) => row.path);
  return (
    <FoldBody fold={fold} className={cn("pb-2", rows.length > 1 && "flex-row flex-wrap gap-2", outlined ? "px-4" : !said && "pl-6.5")}>
      {rows.map((row) => {
        const [block] = row.blocks;
        return block ? <ImageTile key={row.key} asset={{ kind: "activity", runId: block.runId ?? runId, activityId: activityIdOf(block.id) }} label={row.label} compact={rows.length > 1} /> : null;
      })}
    </FoldBody>
  );
}

/** A call outside a step: the same lines a step draws for it. An agent it started keeps its one row, which opens that agent's thread. */
export const ToolRow = memo(function ToolRow({ block, runId }: { block: ToolBlock; runId: string }) {
  const lines = useMemo(() => actLines(workObjects([block], [block], !block.done)), [block]);
  if (block.subagent) return <PlainToolRow block={block} runId={runId} />;
  return (
    <View>
      {lines.map((line) => (
        <LineRow key={line.object.id} line={line} runId={runId} />
      ))}
    </View>
  );
});
