import {
  commandRuns,
  outputLines,
  shortSha,
  type CommandStep,
  type EditLine,
  type FetchObject,
  type GitObject,
  type OutputLine,
  type TestCaseFailure,
  type TestFrame,
  type TestFile,
  type TestsObject,
  type WebObject,
} from "@openorc/client";
import { Fragment, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Animated from "react-native-reanimated";
import { Check, ChevronDown, ChevronUp, GitCommitHorizontal, GitPullRequest, Globe, Minus, Upload, X } from "../generated/icons";
import { syntax } from "../generated/tokens";
import { cn } from "../ui/cn";
import type { IconProps } from "../ui/icon";
import { useMode } from "../ui/mode";
import { arrive, turn } from "../ui/motion";
import { useReducedMotion } from "../ui/reduced-motion";
import { CopyText, Mono, MONO } from "../ui/Mono";
import { Text } from "../ui/Text";
import { Reveal, resizing } from "./fold";
import { monoMetrics } from "./mono-lines";
import { openInApp } from "../ui/web";
import { TranscriptPressable } from "./TranscriptPressable";

export const Quiet = ({ children, bad = false }: { children: ReactNode; bad?: boolean }) => <Text className={cn("text-xs", bad ? "text-bad" : "text-ink-4")}>{children}</Text>;

/**
 * A press that asks for the rest: more rows, words in full, the whole of an output. Its chevron follows the words and
 * points where they open, turning `up` once the rest shows, as the desktop's does under words.
 */
export function More({ label, up = false, expanded, onPress, className }: { label: string; up?: boolean; expanded?: boolean; onPress: () => void; className?: string }) {
  const still = useReducedMotion();
  // The words it first showed; others arrive in their place, as the desktop's swap.
  const [first] = useState(label);
  return (
    <TranscriptPressable
      accessibilityRole="button"
      // A press that opens and closes says so, which also holds the transcript still under it as what it opens grows.
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      onPress={onPress}
      className={cn("min-h-touch flex-row items-center gap-1.5 self-start active:opacity-60", className)}
    >
      <Animated.View key={label} style={label === first || still ? undefined : arrive}>
        <Text className="text-xs text-ink-4">{label}</Text>
      </Animated.View>
      <Animated.View style={turn(up, still)}>
        <ChevronDown size={12} className="text-ink-4" />
      </Animated.View>
    </TranscriptPressable>
  );
}

/** Lines of output a command's console shows before the rest wait behind a count. */
const SCREEN = 12;
/** Past this many cases a cell is too thin to see. */
const MAX_CELLS = 40;
/** A line of the screen in its tone: a pass in green, a failure in red. */
const TONES = { ok: "text-ok", bad: "text-bad" };

/** A few of the lines an edit took out and put in, each on its own soft ground. */
export function EditLines({ lines }: { lines: EditLine[] }) {
  return (
    <View className="gap-0.5">
      {lines.map((line, index) => (
        <View key={index} className={cn("rounded-sm px-2", line.sign === "+" ? "bg-ok-soft" : "bg-bad-soft")}>
          <Text numberOfLines={1} className={cn("font-mono text-xs leading-5", line.sign === "+" ? "text-ink-2" : "text-ink-3")}>
            {`${line.sign === "+" ? "+" : "−"} ${line.text}`}
          </Text>
        </View>
      ))}
    </View>
  );
}

const tone = (line: OutputLine) => (line.tone ? TONES[line.tone] : "text-ink-2");

/** A command's parts in the syntax palette, as the desktop's console paints them. */
const RUN_COLORS = { program: "keyword", flag: "function", value: "string", operator: "comment", comment: "comment" } as const;

/**
 * The command as it was written, a step a line after a `$`, any script a step fed in set under it. The `$` keeps a
 * column of its own, so a step that wraps runs on under its own words, as the desktop's console sets it.
 */
function CommandLines({ steps }: { steps: CommandStep[] }) {
  const colors = syntax[useMode()];
  const { fontScale } = useWindowDimensions();
  return (
    <View className="gap-1 px-4 py-3">
      {steps.map((step, index) => (
        <Fragment key={index}>
          <View className="flex-row">
            <Text prose className={MONO} style={{ width: 2 * monoMetrics(fontScale).char, color: colors.comment }}>
              $
            </Text>
            <Text prose selectable className={cn(MONO, "min-w-0 flex-1 text-ink")}>
              {commandRuns(step.text).map((run, at) =>
                run.tone === "plain" ? (
                  run.text
                ) : (
                  <Text key={at} prose className={MONO} style={{ color: colors[RUN_COLORS[run.tone]] }}>
                    {run.text}
                  </Text>
                ),
              )}
            </Text>
          </View>
          {step.body ? (
            <Text prose selectable className={cn(MONO, "pl-4 text-ink-2")}>
              {step.body.code}
            </Text>
          ) : null}
        </Fragment>
      ))}
    </View>
  );
}

/** A quiet line in the console that opens the lines it holds back, its chevron where a command's `$` stands. */
function MoreLines({ up = false, onPress, children }: { up?: boolean; onPress: () => void; children: ReactNode }) {
  const { fontScale } = useWindowDimensions();
  const Chevron = up ? ChevronUp : ChevronDown;
  return (
    <TranscriptPressable accessibilityRole="button" onPress={onPress} hitSlop={12} className="flex-row items-center self-start active:opacity-60">
      <View style={{ width: 2 * monoMetrics(fontScale).char }}>
        <Chevron size={12} className="text-ink-4" />
      </View>
      <Text className="text-xs leading-5 text-ink-4">{children}</Text>
    </TranscriptPressable>
  );
}

/** What a run printed, its last lines under a line for the earlier ones, or, `closed`, all of it behind one line. */
function Printed({ lines, closed, onAll }: { lines: OutputLine[]; closed: boolean; onAll: () => void }) {
  if (closed)
    return (
      <View className="px-4 py-3">
        <MoreLines onPress={onAll}>
          {lines.length} {lines.length === 1 ? "line" : "lines"} of output
        </MoreLines>
      </View>
    );
  const shown = lines.slice(-SCREEN);
  const hidden = lines.length - shown.length;
  return (
    <View className="px-4 py-3">
      {hidden ? (
        <MoreLines up onPress={onAll}>
          {hidden} earlier {hidden === 1 ? "line" : "lines"}
        </MoreLines>
      ) : null}
      {shown.map((line, index) => (
        // A failure reads in full; every other line keeps to one row.
        <Text key={index} prose selectable numberOfLines={line.tone === "bad" ? undefined : 1} className={cn(MONO, tone(line))}>
          {line.text || " "}
        </Text>
      ))}
    </View>
  );
}

/**
 * A command as it ran, in one block as on the desktop: the command as written, then under a hairline what it printed,
 * a pass in green and a failure in red. Pressing the earlier lines shows all of it in place. `closed` keeps what it
 * printed behind one line, for a run whose results already read it. Copy under the block copies the command.
 */
export function Console({ steps, text, closed = false }: { steps: CommandStep[]; text: string; closed?: boolean }) {
  const [whole, setWhole] = useState(false);
  const still = useReducedMotion();
  const lines = useMemo(() => outputLines(text, Infinity).lines, [text]);
  if (!steps.length && !lines.length) return null;
  const command = steps.map((step) => (step.body ? `${step.text}\n${step.body.code}` : step.text)).join("\n");
  return (
    <View className="gap-1.5">
      {/* Showing the rest of what it printed, the box moves its edge to where the lines end. */}
      <Animated.View layout={still ? undefined : resizing} className="overflow-hidden rounded-xl bg-surface-2">
        {steps.length ? <CommandLines steps={steps} /> : null}
        {lines.length ? (
          <View className={cn(steps.length > 0 && "border-line-strong")} style={steps.length > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}>
            {whole ? (
              <Mono bare text={lines.map((line) => line.text).join("\n")} lineTone={(_, index) => (lines[index] ? tone(lines[index]) : "text-ink-2")} />
            ) : (
              <Printed lines={lines} closed={closed} onAll={() => setWhole(true)} />
            )}
          </View>
        ) : null}
      </Animated.View>
      {steps.length ? (
        <View className="flex-row justify-end px-1">
          <CopyText text={command} />
        </View>
      ) : null}
    </View>
  );
}

function duration(ms: number | null): string | null {
  if (ms === null) return null;
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

const counted = (count: number, word: string) => (count ? `${count} ${word}` : "");

/** A run's count in words after its mark, failures first, and a cell per case when there are few enough to see. */
function Count({ tests }: { tests: TestsObject }) {
  const run = tests.run;
  if (!run || run.passed + run.failed + run.skipped === 0) return <Text className="text-ink-2">{tests.chip.label}</Text>;
  const cells = [...Array<string>(run.passed).fill("bg-ok"), ...Array<string>(run.failed).fill("bg-bad"), ...Array<string>(run.skipped).fill("bg-ink-4")];
  const state = runState(run);
  const Mark = marks[state];
  return (
    <View className="flex-row flex-wrap items-center gap-2.5">
      <View className="w-4 items-center">
        <Mark size={14} className={markTone[state]} />
      </View>
      <Text className="text-ink-3">
        {run.failed ? <Text className="text-bad">{run.failed} failed</Text> : null}
        {run.failed ? " · " : null}
        <Text className={run.failed ? "text-ink-3" : "text-ink"}>{run.passed} passed</Text>
        {run.skipped ? ` · ${run.skipped} skipped` : null}
      </Text>
      {cells.length <= MAX_CELLS ? (
        <View className="flex-row gap-0.5" accessibilityElementsHidden>
          {cells.map((color, index) => (
            <View key={index} className={cn("h-3 w-1 rounded-sm", color)} />
          ))}
        </View>
      ) : null}
      {duration(run.durationMs) ? <Text className="ml-auto text-xs text-ink-4 tabular-nums">{duration(run.durationMs)}</Text> : null}
    </View>
  );
}

const marks = { passed: Check, failed: X, skipped: Minus };

/** How a run came out, for its mark: failed when any case failed, passed when any passed, else skipped. */
function runState(run: { failed: number; passed: number }): keyof typeof marks {
  if (run.failed) return "failed";
  return run.passed ? "passed" : "skipped";
}
const markTone = { passed: "text-ok", failed: "text-bad", skipped: "text-ink-4" };

/** A case that failed: its name, what went wrong, what was expected and got, then where in the project's own code. */
function FailedCase({ failure }: { failure: TestCaseFailure }) {
  return (
    <View className="gap-1 pb-2 pl-6.5">
      <Text className="text-ink">{failure.name}</Text>
      {failure.message ? (
        <Text selectable className="font-mono text-xs leading-5 text-bad">
          {failure.message}
        </Text>
      ) : null}
      {failure.detail.length ? (
        <View className="rounded-xl bg-surface-2 px-3 py-2">
          <Text selectable className="font-mono text-xs leading-5 text-ink-2">
            {failure.detail.join("\n")}
          </Text>
        </View>
      ) : null}
      <Frames frames={failure.frames} />
    </View>
  );
}

/** Where it failed in the project's own code. Code the project did not write waits behind a count, as on the desktop. */
function Frames({ frames }: { frames: TestFrame[] }) {
  const [library, setLibrary] = useState(false);
  const own = frames.filter((frame) => !frame.library);
  const others = frames.filter((frame) => frame.library);
  if (!frames.length) return null;
  return (
    <View className="gap-0.5">
      {own.map((frame, index) => (
        <Text key={index} selectable className="font-mono text-xs leading-5 text-ink-2">{`${frame.path}:${frame.line}`}</Text>
      ))}
      {library ? (
        <Reveal className="gap-0.5">
          {others.map((frame, index) => (
            <Text key={index} selectable className="font-mono text-xs leading-5 text-ink-4">{`${frame.path}:${frame.line}`}</Text>
          ))}
        </Reveal>
      ) : null}
      {/* Its touch room reaches over the lines around it, so the count keeps the height of a line. */}
      {others.length && !library ? <More label={`${others.length} library ${others.length === 1 ? "frame" : "frames"}`} onPress={() => setLibrary(true)} className="-my-3.5" /> : null}
    </View>
  );
}

function FileRow({ file }: { file: TestFile }) {
  const Mark = marks[file.state];
  const name = file.path.split(/[\\/]/).at(-1) ?? file.path;
  const folder = file.path.slice(0, -name.length).replace(/[\\/]$/, "");
  const counts = [counted(file.failed, "failed"), counted(file.passed, "passed"), counted(file.skipped, "skipped")].filter(Boolean).join(" · ");
  return (
    <View>
      <View className="min-h-control-row flex-row items-center gap-2.5">
        <View className="w-4 items-center">
          <Mark size={14} className={markTone[file.state]} />
        </View>
        <Text numberOfLines={1} className="min-w-0 flex-shrink text-ink">
          {name}
        </Text>
        {/* Its folder, quiet after its name as the desktop's, gives way first, keeping the end of its path. */}
        {folder ? (
          <Text numberOfLines={1} ellipsizeMode="head" className="min-w-0 shrink-100 text-xs text-ink-4">
            {folder}
          </Text>
        ) : null}
        <Text numberOfLines={1} className="ml-auto text-xs text-ink-4 tabular-nums">
          {[counts, duration(file.ms)].filter(Boolean).join("  ")}
        </Text>
      </View>
      {file.failures.map((failure, index) => (
        <FailedCase key={`${index}:${failure.name}`} failure={failure} />
      ))}
    </View>
  );
}

/** Files a run lists before the rest wait behind a count. */
const FILES = 8;

/**
 * A test run: its count and cells, then the files it ran, failed ones first, each failed case under its file with
 * what went wrong and where. A run whose output named no file shows the first failures it named.
 */
export function TestsView({ tests, files }: { tests: TestsObject; files: TestFile[] }) {
  const [all, setAll] = useState(false);
  const rest = files.slice(FILES);
  const named = files.length ? [] : (tests.run?.failures ?? []).slice(0, 3);
  return (
    <View className="gap-2">
      <Count tests={tests} />
      {files.slice(0, FILES).map((file) => (
        <FileRow key={file.path} file={file} />
      ))}
      {all ? (
        <Reveal className="gap-2">
          {rest.map((file) => (
            <FileRow key={file.path} file={file} />
          ))}
        </Reveal>
      ) : null}
      {rest.length && !all ? <More label={`${rest.length} more files`} onPress={() => setAll(true)} /> : null}
      {named.map((failure, index) => (
        <View key={index} className="gap-1">
          <Text className="text-ink">{failure.name}</Text>
          {failure.message ? <Text className="font-mono text-xs leading-5 text-bad">{failure.message}</Text> : null}
        </View>
      ))}
    </View>
  );
}

/** A row that leads somewhere on the web: a mark, a name and the quiet words under it. */
function LinkRow({ icon: Icon, name, note, url }: { icon: ComponentType<IconProps>; name: string; note: string; url: string | null }) {
  return (
    <TranscriptPressable
      accessibilityRole={url ? "link" : undefined}
      disabled={!url}
      onPress={() => url && openInApp(url)}
      className="-mx-2 min-h-touch flex-row items-center gap-2.5 rounded-xl px-2 py-1.5 active:bg-surface-2"
    >
      <Icon size={16} className="text-ink-4" />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1}>{name}</Text>
        {note ? (
          <Text numberOfLines={1} className="text-xs text-ink-4">
            {note}
          </Text>
        ) : null}
      </View>
    </TranscriptPressable>
  );
}

const host = (url: string) => url.replace(/^https?:\/\/(?:www\.)?/, "").split("/")[0] ?? url;

/** The pages a web search found, each a way to its page. */
export function Links({ web }: { web: WebObject }) {
  return (
    <View>
      {web.links.map((link) => (
        <LinkRow key={link.url} icon={Globe} name={link.title || host(link.url)} note={host(link.url)} url={link.url} />
      ))}
    </View>
  );
}

/** A page that was read: its address, and the first of what it said. */
export function Fetched({ fetch }: { fetch: FetchObject }) {
  return (
    <View className="gap-2">
      <LinkRow icon={Globe} name={host(fetch.url)} note={fetch.url.replace(/^https?:\/\//, "")} url={fetch.url} />
      {fetch.excerpt ? (
        <Text selectable className="text-ink-2">
          {fetch.excerpt}
        </Text>
      ) : null}
    </View>
  );
}

/** What a step did with Git: the commits it made, where it pushed them, and the pull request it opened. */
export function GitView({ git }: { git: GitObject }) {
  const { push, pullRequest } = git;
  return (
    <View>
      {git.commits.map((commit) => (
        <LinkRow key={commit.sha} icon={GitCommitHorizontal} name={commit.subject} note={shortSha(commit.sha)} url={null} />
      ))}
      {push ? <LinkRow icon={Upload} name={push.state === "failed" ? `Push to ${push.remote} failed` : `Pushed to ${push.remote}`} note={git.branch ?? ""} url={null} /> : null}
      {pullRequest ? <LinkRow icon={GitPullRequest} name={pullRequest.title ?? "Pull request"} note={pullRequest.number === null ? "" : `#${pullRequest.number}`} url={pullRequest.url} /> : null}
    </View>
  );
}
