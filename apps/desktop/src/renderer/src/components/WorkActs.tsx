import { Fragment, useMemo, useState, type FocusEventHandler, type ReactNode } from "react";
import {
  commandRuns,
  commandScript,
  hitFiles,
  hitTerms,
  lineCall,
  lineEnd,
  lineFile,
  lineMark,
  lineOpens,
  lineState,
  lineWords,
  objectState,
  outputLines,
  printedBy,
  workDuration,
  type ActLine,
  type OutputLine,
  type Block,
  type CommandObject,
  type CommandStep,
  type ImageObject,
  type LineResult,
  type ReadObject,
  type TestsObject,
  type WorkObject,
} from "@openorc/client";
import { cn } from "../lib/cn";
import { useGrow } from "../lib/use-grow";
import { useScrollEdges } from "../lib/use-scroll-edges";
import { useToolOutput } from "../lib/tool-output";
import { useVisited } from "../lib/use-visited";
import { ChevronRight, FileText, GitBranch, Image, Lightbulb, Terminal } from "./icons";
import { MoreLines } from "./MoreLines";
import { WorkingMark } from "./StateMark";
import { ThreadImage, ThreadLink } from "./ThreadImages";
import { toolIcons } from "./tool-icons";
import { Script } from "./ToolCommand";
import { GitGraph } from "./WorkGit";
import { CodeWords } from "./CodeWords";
import { ChipIcon, SizeStat, type RenderBlocks } from "./WorkMarks";
import { WorkDiff } from "./WorkDiff";
import { WebResults } from "./WorkObjects";
import { fileHref, FilePeek, ReadView } from "./WorkRead";
import { Found } from "./WorkSearch";
import { TestsRun, useTestFiles } from "./WorkTests";
import "./ToolDetail.css";
import "./WorkActs.css";
import { useUnfolding } from "../lib/use-unfolding";

/** Lines of output a command shows before the rest wait behind a count. */
const SHOWN = 12;

/** What draws as a command that ran: a command, a test run, or a read that failed, whose shell or tool said why. */
type Ran = CommandObject | TestsObject | ReadObject;
type ToolBlock = Extract<Block, { kind: "tool" }>;

/** The thing itself, drawn as what it is. */
function ActBody({ object, renderBlocks }: { object: WorkObject; renderBlocks: RenderBlocks }) {
  switch (object.kind) {
    case "command":
      return <RunView object={object} />;
    case "tests":
      return <TestsBody tests={object} />;
    case "search":
      return <Found files={hitFiles(object)} terms={hitTerms(object.chip)} unseen={object.hits.every((hit) => hit.line === null) ? Math.max(0, (object.matches ?? 0) - hitFiles(object).length) : 0} />;
    case "read":
      return object.state === "failed" ? <FailedRead read={object} renderBlocks={renderBlocks} /> : <ReadView read={object} renderBlocks={renderBlocks} />;
    case "edit":
      return <WorkDiff edit={object} />;
    case "web":
      return <WebResults web={object} />;
    case "fetch":
      return <p className="work-quote">{object.excerpt}</p>;
    case "git":
      return <GitGraph git={object} />;
    case "tool":
      return <div className="work-act-call">{renderBlocks(object.blocks, true)}</div>;
    case "image":
      return <Pictures image={object} />;
  }
}

/**
 * A read that failed opens to what went wrong: each call that failed as it ran and what it said, which holds the
 * reason. A read of several things lists them first, the failed ones marked.
 */
function FailedRead({ read, renderBlocks }: { read: ReadObject; renderBlocks: RenderBlocks }) {
  const failed = read.blocks.filter((block): block is ToolBlock => block.kind === "tool" && objectState(block) === "failed");
  return (
    <div className="work-failed">
      {read.rows.length > 1 ? <ReadView read={read} renderBlocks={renderBlocks} /> : null}
      {failed.map((call) => (
        <RunView key={call.id} object={read} call={call} />
      ))}
    </div>
  );
}

/** The pictures a line looked at, small and side by side; each opens whole. */
function Pictures({ image }: { image: ImageObject }) {
  return <div className="work-pictures">{image.rows.map((row) => (row.path ? <ThreadImage key={row.key} src={row.path} alt={row.label} compact /> : null))}</div>;
}

/** A test run as its command and its results; what it printed shows only when it named no file to draw, since the results are that output read. */
function TestsBody({ tests }: { tests: TestsObject }) {
  const { files, cwd, output } = useTestFiles(tests);
  const call = lineCall(tests);
  if (!call) return null;
  return (
    <RunDrawn object={tests} call={call} output={output} printed={!files.length}>
      <TestsRun tests={tests} files={files} cwd={cwd} />
    </RunDrawn>
  );
}

/** One step of the command as written, after a `$`, its programs, flags and values in the syntax palette. */
function CommandLine({ text }: { text: string }) {
  const runs = useMemo(() => commandRuns(text), [text]);
  return (
    <p className="work-command-line">
      <span data-tone="operator">$ </span>
      {runs.map((run, at) =>
        run.tone === "plain" ? (
          run.text
        ) : (
          <span key={at} data-tone={run.tone}>
            {run.text}
          </span>
        ),
      )}
    </p>
  );
}

/** The command as it was written, a step a line, any script a step fed in set under it. */
function CommandBlock({ steps }: { steps: CommandStep[] }) {
  return (
    <div className="work-command">
      {steps.map((step, index) => (
        <Fragment key={index}>
          <CommandLine text={step.text} />
          {step.body ? <Script code={step.body.code} language={step.body.language} /> : null}
        </Fragment>
      ))}
    </div>
  );
}

/**
 * What a run printed, plain: its last `kept` lines, a pass in green and a failure in red, a caret while it runs. The
 * lines held back wait behind a line of their own above them and, opened, grow in where it stood as it fades; with none
 * kept, that line says how many it printed.
 */
function Printed({ lines, kept, whole, running, onAll }: { lines: OutputLine[]; kept: number; whole: boolean; running: boolean; onAll: () => void }) {
  const edges = useScrollEdges("x");
  const rows = useScrollEdges("y");
  // Opened, the box grows from where its edge stood to where its room ends.
  const grow = useGrow<HTMLDivElement>();
  const open = () => {
    grow.before();
    onAll();
  };
  const held = Math.max(0, lines.length - kept);
  const line = (line: OutputLine, at: number) => (
    <span key={`${at}:${line.text}`} data-tone={line.tone ?? undefined}>
      {line.text || " "}
    </span>
  );
  const shows = whole || kept > 0;
  return (
    <div ref={grow.ref} className="work-output" data-live={(shows && running) || undefined} data-whole={whole || undefined}>
      {held > 0 ? (
        <MoreLines up={kept > 0} expanded={whole} hidden={whole} onPress={open}>
          {kept > 0 ? `${held} earlier ${held === 1 ? "line" : "lines"}` : `${lines.length} ${lines.length === 1 ? "line" : "lines"} of output`}
        </MoreLines>
      ) : null}
      {shows ? (
        <div {...rows} className="work-output-room scroll-edges">
          <div {...edges} className="work-output-lines scroll-edges-x">
            {held > 0 && whole ? <div className="work-output-held">{lines.slice(0, held).map(line)}</div> : null}
            {lines.slice(held).map((each, at) => line(each, held + at))}
            {running ? <span className="work-output-caret" aria-hidden="true" /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const NO_CALL: ToolBlock = { id: "", kind: "tool", name: "", input: null, done: true };

/** A command as it ran. An output the loaded page left out is read from the thread's log, the last lines kept for it showing until it is here. */
function RunView({ object, call = lineCall(object) }: { object: Ran; call?: ToolBlock }) {
  const output = useToolOutput(call ?? NO_CALL, Boolean(call));
  return call ? <RunDrawn object={object} call={call} output={output} /> : null;
}

/**
 * A run in one outline: the command as written, then what it printed, `output`, under a hairline. `children` follow
 * the outline, such as the results a test run's output was read into; with those, what it printed waits behind a
 * press.
 */
function RunDrawn({ object, call, output, printed = true, children }: { object: Ran; call: ToolBlock; output: unknown; printed?: boolean; children?: ReactNode }) {
  const [whole, setWhole] = useState(false);
  const steps = useMemo(() => commandScript(call), [call]);
  const text = useMemo(() => printedBy(object, call.outputOmitted ? { ...call, output } : call), [object, call, output]);
  const lines = useMemo(() => outputLines(text, Infinity).lines, [text]);
  const running = object.state === "running";
  // Nothing printed yet shows the caret while it runs, unless results stand in for the output.
  const says = lines.length > 0 || (running && printed);
  return (
    <div className="work-run">
      {steps.length || says ? (
        <div className="work-console">
          {steps.length ? <CommandBlock steps={steps} /> : null}
          {says ? <Printed lines={lines} kept={printed ? SHOWN : 0} whole={whole} running={running} onAll={() => setWhole(true)} /> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** The mark at a line's start: the file's own for one file, else what kind of thing it is. */
function ActMark({ object }: { object: WorkObject }) {
  const mark = lineMark(object);
  if (mark.kind === "chip") return <ChipIcon chip={mark.chip} />;
  const Icon = mark.kind === "tool" ? toolIcons[mark.icon] : MARKS[mark.kind];
  return <Icon size={16} className="work-chip-icon" />;
}

const MARKS = { git: GitBranch, run: Terminal, image: Image, unnamed: FileText };

/** Lines listed on their own, such as the searches a folded line holds; the newest is open while the step is on it. */
export function ActGroup({ group, current, renderBlocks }: { group: ActLine[]; current: boolean; renderBlocks: RenderBlocks }) {
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const newest = current ? group[group.length - 1]!.object.id : undefined;
  const isOpen = (id: string) => chosen.get(id) ?? id === newest;
  return (
    <ol className="work-acts">
      {group.map((line) => (
        <ActRow
          key={line.object.id}
          line={line}
          open={isOpen(line.object.id)}
          current={false}
          onToggle={() => setChosen((known) => new Map(known).set(line.object.id, !isOpen(line.object.id)))}
          renderBlocks={renderBlocks}
        />
      ))}
    </ol>
  );
}

/**
 * How a line came out, at its end: still going, an edit's size, or a few words. A line whose opened body shows its
 * own progress, as a test run's tally does, leaves its cube to the body.
 */
function ActResult({ result, marked = true }: { result: LineResult; marked?: boolean }) {
  if (!result) return null;
  if (result.kind === "running")
    return (
      <>
        <span>{result.since}</span>
        {marked ? <WorkingMark size={14} /> : null}
      </>
    );
  if (result.kind === "words") return <span data-tone={result.bad ? "bad" : undefined}>{result.text}</span>;
  return (
    <>
      {result.created ? <span>New</span> : null}
      {result.added > 0 || result.removed > 0 ? <SizeStat added={result.added} removed={result.removed} /> : null}
    </>
  );
}

/** Says a row opens, and turns once it has. */
function RowChevron({ open }: { open: boolean }) {
  return <ChevronRight size={12} className={cn("work-chevron", open && "rotate-90")} />;
}

/**
 * A line's mark, words and result. A row of an outline, or a line read as its step's sentence, takes no mark
 * (`marked` false). A line that opens says so with a chevron; `open` is left out for one that does not.
 */
function ActWords({ line, marked, open }: { line: ActLine; marked: boolean; open?: boolean }) {
  const words = lineWords(line);
  const end = lineEnd(line);
  return (
    <>
      {marked ? <ActMark object={line.object} /> : null}
      <span className="work-act-words" data-mono={words.code || undefined}>
        {words.verb ? <span className="work-act-verb">{`${words.verb} `}</span> : null}
        <span className="work-act-name">{words.code ? words.name : <CodeWords text={words.name} />}</span>
      </span>
      {open !== undefined ? <RowChevron open={open} /> : null}
      <span className="work-act-result">
        {end.times ? <span>{end.times}</span> : null}
        <ActResult result={end.result} marked={!(open && line.object.kind === "tests")} />
      </span>
    </>
  );
}

/**
 * One thing a step did, on its own line: what it was, what it touched and how it came out. Pressing the line opens
 * the thing under it, drawn as what it is; pressing again folds it back to the line. One file read is the file's link
 * instead, which shows its lines under the pointer. `current` marks the line the step is on now; `outlined` sets the
 * line as a row of an outline; `said` reads a finished step's one line as the sentence it stands for; `focus` tells
 * the step when the reader is on the line.
 */
export function ActRow({
  line,
  open,
  current,
  outlined = false,
  said = false,
  onToggle,
  focus,
  renderBlocks,
}: {
  line: ActLine;
  open: boolean;
  current: boolean;
  outlined?: boolean;
  said?: boolean;
  onToggle: () => void;
  focus?: { onFocus: FocusEventHandler; onBlur: FocusEventHandler };
  renderBlocks: RenderBlocks;
}) {
  const { object, group } = line;
  const marked = !outlined && !said;
  // Drawn from the first time it opens, so folding it has something to fold.
  const [seen, setSeen] = useState(open);
  if (open && !seen) setSeen(true);
  const unfolding = useUnfolding(open);
  const state = lineState(line);
  const file = lineFile(object);
  if (file)
    return (
      <li className="work-act" data-state={state} data-said={said || undefined} {...focus}>
        <FilePeek chip={file} className="work-act-head">
          <ThreadLink href={fileHref(file)}>
            <ActWords line={line} marked={marked} />
          </ThreadLink>
        </FilePeek>
      </li>
    );
  if (!group.length && !lineOpens(object))
    return (
      <li className="work-act" data-state={state} data-said={said || undefined} {...focus}>
        <div className="work-act-head">
          <ActWords line={line} marked={marked} />
        </div>
      </li>
    );
  const body = group.length ? <ActGroup group={group} current={current} renderBlocks={renderBlocks} /> : <ActBody object={object} renderBlocks={renderBlocks} />;
  return (
    <li className="work-act" data-state={state} data-said={said || undefined} data-open={open || undefined} {...focus}>
      <button type="button" className="work-act-head" aria-expanded={open} onClick={onToggle}>
        <ActWords line={line} marked={marked} open={open} />
      </button>
      <div hidden={!open} data-unfolding={unfolding || undefined} className="work-act-body motion-collapse">
        {seen ? body : null}
      </div>
    </li>
  );
}

/** A step's thoughts as one line, the first of them in its own words after "Thought"; pressing it shows them in full. */
export function ThoughtRow({ said, took, open, outlined = false, onToggle, children }: { said: string; took: number; open: boolean; outlined?: boolean; onToggle: () => void; children: ReactNode }) {
  // Drawn from the first time it opens, so folding it has something to fold.
  const seen = useVisited(open);
  return (
    <li className="work-act" data-state="done" data-open={open || undefined}>
      <button type="button" className="work-act-head" aria-expanded={open} onClick={onToggle}>
        {outlined ? null : <Lightbulb size={16} className="work-chip-icon" />}
        <span className="work-act-words">
          <span className="work-act-verb">Thought </span>
          <span className="work-act-name">
            <CodeWords text={said} />
          </span>
        </span>
        <RowChevron open={open} />
        <span className="work-act-result">{took >= 1000 ? <span>{workDuration(took)}</span> : null}</span>
      </button>
      <div hidden={!open} className="work-act-body motion-collapse">
        {seen ? children : null}
      </div>
    </li>
  );
}
