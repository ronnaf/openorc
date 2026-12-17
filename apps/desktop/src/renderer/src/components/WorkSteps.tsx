import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import {
  type Block,
  isLive,
  isSignal,
  liveHeadline,
  workEntries,
  type LiveHeadline,
  type PlanItem,
  type WorkEntry,
  type WorkPhase,
  workObjects,
  firstThought,
  stepLines,
  stepRows,
  stepSentence,
  stepThoughts,
  stepTitle,
  stepWaiting,
  showsLive,
  rolledLines,
  type ActLine,
  type RolledLines,
  type WorkObject,
  type StepSentence,
  type StepThoughts,
  workMarkKind,
  threadMarkMotion,
} from "@openorc/client";
import { cn } from "../lib/cn";
import { useVisited } from "../lib/use-visited";
import { useUnfolding } from "../lib/use-unfolding";
import { Check, ChevronRight, Lightbulb, X } from "./icons";
import { StateMark, WorkingMark } from "./StateMark";
import type { RenderBlocks } from "./WorkMarks";
import { ActRow, ThoughtRow } from "./WorkActs";
import { CodeWords } from "./CodeWords";
import { WorkTimeline } from "./WorkTimeline";
import "./WorkSteps.css";

/**
 * A turn's work as writing on the conversation's own ground. Each step leads with what the agent said about it, in
 * full and in the reply's own ink. The step under way shows each thing it does as a line while it does it; once done,
 * its lines fold into one quiet sentence of what it did, which opens them again. A plan is a quiet checklist whose
 * marks say where it stands. `turn` is every block of the turn, so a reply streaming below the work keeps the live
 * step quiet. `timeline` draws the same work in time instead, for a turn that changed files.
 */
export function WorkSteps({
  blocks,
  turn,
  live,
  timeline = false,
  taskCards = true,
  pinned,
  renderBlocks,
}: {
  blocks: Block[];
  turn: Block[];
  live: boolean;
  timeline?: boolean;
  taskCards?: boolean | undefined;
  pinned?: string | undefined;
  renderBlocks: RenderBlocks;
}) {
  const every = useMemo(() => workEntries(blocks, taskCards, pinned), [blocks, taskCards, pinned]);
  // While the turn runs, its live line says it is waiting; a finished wait is not a row of its own.
  const entries = useMemo(() => (live ? every.filter((entry) => entry.kind !== "blocks" || !entry.blocks.every(isSignal)) : every), [every, live]);
  const headline = live ? liveHeadline(entries, turn) : null;
  if (timeline)
    return (
      <div className="work-written motion-arrive">
        <WorkTimeline entries={entries} turn={turn} live={live} renderBlocks={renderBlocks} />
      </div>
    );
  return (
    <div className="work-written motion-arrive">
      <ol className="work-lines">
        {entries.map((entry) => (
          <EntryView key={entryId(entry)} entry={entry} turn={turn} headline={headline} live={live} renderBlocks={renderBlocks} />
        ))}
        {headline && !headline.entryId ? (
          <li className="work-line" data-state="running" role="status">
            <LiveLine headline={headline} />
          </li>
        ) : null}
      </ol>
    </div>
  );
}

/**
 * The folded work's single line: what the turn is doing now. `lead` says how that stands to the reader's message,
 * for work a newer message is waiting behind.
 */
export function WorkNow({ blocks, turn, taskCards = true, lead }: { blocks: Block[]; turn: Block[]; taskCards?: boolean | undefined; lead?: string }) {
  const entries = useMemo(() => workEntries(blocks, taskCards), [blocks, taskCards]);
  const headline = liveHeadline(entries, turn);
  return headline ? (
    <div className="work-now motion-arrive" role="status">
      <WorkingMark kind={workMarkKind(turn.findLast(isLive))} />
      {lead ? <span className="work-now-lead">{lead}</span> : null}
      <LiveWords headline={headline} />
    </div>
  ) : null;
}

/**
 * A call an earlier turn started that is still running. A message sent meanwhile is read once it ends, so until the
 * newest turn has work of its own, its place says what is being finished first.
 */
export function CarriedWork({
  showActivity,
  live,
  work,
  carried,
  named,
  taskCards,
}: {
  showActivity: boolean;
  live: boolean;
  work: Block[];
  carried: Block[] | undefined;
  named: string | undefined;
  taskCards: boolean | undefined;
}) {
  if (!showActivity || !live || work.length || !carried?.length) return null;
  return (
    <section className="work-section" aria-label={named ? `${named}’s work` : "Agent work"}>
      <WorkNow blocks={carried} turn={carried} taskCards={taskCards} lead="Finishing first:" />
    </section>
  );
}

function entryId(entry: WorkEntry): string {
  return entry.kind === "phase" ? entry.phase.id : entry.id;
}

function EntryView({ entry, turn, headline, live, renderBlocks }: { entry: WorkEntry; turn: Block[]; headline: LiveHeadline | null; live: boolean; renderBlocks: RenderBlocks }) {
  if (entry.kind === "phase") {
    const current = headline?.entryId === entry.phase.id ? headline : null;
    const message = entry.phase.origin === "narration" ? entry.phase.source?.id : undefined;
    // Only the live phase reads the rest of the turn (a test run's earlier count), so finished phases hold still while it streams.
    return <PhaseView phase={entry.phase} headline={current} earlier={current ? turn : undefined} settled={!live} message={message} renderBlocks={renderBlocks} />;
  }
  if (entry.kind === "plan") return <PlanView items={entry.items} live={live} />;
  return (
    <li className="work-line">
      <div className="work-rail-blocks">{renderBlocks(entry.blocks)}</div>
    </li>
  );
}

/** What is happening now, in ink, arriving afresh as it changes; the turn's state below it keeps the time. */
function LiveWords({ headline }: { headline: LiveHeadline }) {
  // A thought with words says more than "Thinking" does.
  const words = headline.thought ?? headline.label;
  return (
    <span key={words} className="work-line-text motion-arrive" data-tip={words}>
      <CodeWords text={words} />
    </span>
  );
}

/**
 * What the turn is doing between its calls, as a line that moves: its words shimmer, and the turn's state at its end
 * keeps the time. A thought no step shows is open under it, its newest lines arriving as they are written.
 */
function LiveLine({ headline }: { headline: LiveHeadline }) {
  const { thinking } = headline;
  return (
    <div className="work-act work-live" data-state="running">
      <div className="work-act-head">
        {thinking ? <Lightbulb size={16} className="work-chip-icon" /> : <WorkingMark size={16} />}
        <span className="work-act-words">
          <span className="work-live-words">{thinking ? "Thinking" : <CodeWords text={headline.label} />}</span>
        </span>
      </div>
      {headline.aside ? <LiveThought text={headline.aside} /> : null}
    </div>
  );
}

/**
 * A thought as it is written: its newest lines. Once it is taller than its room the older lines run off the top,
 * and only then does the top fade.
 */
function LiveThought({ text }: { text: string }) {
  const room = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const element = room.current;
    const written = element?.firstElementChild;
    if (element && written instanceof HTMLElement) setOver(written.offsetHeight > element.clientHeight + 1);
  }, [text]);
  return (
    <div ref={room} className="work-live-thought" data-over={over || undefined}>
      <p>
        <CodeWords text={text} />
      </p>
    </div>
  );
}

export type StepState = "pending" | "running" | "done" | "failed";

/**
 * A step's mark: an empty ring, the cube at work while it runs, an ink check once done, a cross once it failed. Checks and
 * crosses land with one overshoot.
 */
export function StepMark({ state }: { state: StepState }) {
  return (
    <span className="step-mark" data-state={state} aria-hidden="true">
      {state === "running" ? <WorkingMark /> : null}
      {state === "done" ? (
        <span className="step-check">
          <Check size={11} strokeWidth={2.25} />
        </span>
      ) : null}
      {state === "failed" ? (
        <span className="step-check" data-failed="">
          <X size={11} strokeWidth={2.25} />
        </span>
      ) : null}
      {state === "pending" ? <span className="step-ring" /> : null}
    </span>
  );
}

/** `message` is the narration the phase is named after, which marks the step when that message is asked for. */
type PhaseProps = {
  phase: WorkPhase;
  headline: LiveHeadline | null;
  /** The turn's blocks, for the live phase only. */
  earlier: Block[] | undefined;
  /** The turn has ended, so a call still open stopped with it. */
  settled: boolean;
  message?: string | undefined;
  renderBlocks: RenderBlocks;
};

/** A finished phase whose blocks are all the same objects has nothing new to show while another streams. */
const samePhase = (a: PhaseProps, b: PhaseProps) =>
  a.phase.id === b.phase.id &&
  a.phase.title === b.phase.title &&
  a.headline?.label === b.headline?.label &&
  a.headline?.since === b.headline?.since &&
  a.headline?.thinking === b.headline?.thinking &&
  a.earlier === b.earlier &&
  a.settled === b.settled &&
  a.phase.blocks.length === b.phase.blocks.length &&
  a.phase.blocks.every((block, i) => block === b.phase.blocks[i]);

/**
 * Which of a step's lines are open. While the step runs, the newest thing it did is open when it moves as it happens,
 * and the ones before it are each one line; once it is done they all are. A line the reader pressed stays as they
 * left it. `held` are the lines the reader has open or is on, which stay in view while the step's earlier lines roll up.
 */
function useOpenLines(current: string | undefined) {
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [focused, setFocused] = useState<string | null>(null);
  const isOpen = (id: string) => chosen.get(id) ?? id === current;
  const held = new Set([...chosen].flatMap(([id, open]) => (open ? [id] : [])));
  if (focused) held.add(focused);
  // Focus that moves to another line of the step, or out of it, lets go of this one.
  const focus = (id: string) => ({
    onFocus: () => setFocused(id),
    onBlur: (event: FocusEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused((known) => (known === id ? null : known));
    },
  });
  return { isOpen, held, focus, toggle: (id: string) => setChosen((known) => new Map(known).set(id, !isOpen(id))) };
}

/** The id a step's thoughts open under, beside the ids of its things. */
const THOUGHTS = "thoughts";

/** A step's thoughts, in full: each titled one with what it said, then the untitled ones as written. */
function StepThoughts({ titled, texts }: Pick<StepThoughts, "titled" | "texts">) {
  return (
    <div className="work-thoughts motion-stagger">
      {titled.map((thought, index) => {
        // The line above already says the first title, so the first thought opens to its words alone.
        const title = index === 0 ? null : thought.title;
        if (!title && !thought.body) return null;
        return (
          <p key={index} className="motion-arrive">
            {title ? (
              <span className="work-thought-title">
                <CodeWords text={title} />
              </span>
            ) : null}
            {title && thought.body ? " " : null}
            {thought.body ? <CodeWords text={thought.body} /> : null}
          </p>
        );
      })}
      {texts
        .flatMap((text) => text.split(/\n\s*\n/))
        .filter((paragraph) => paragraph.trim())
        .map((paragraph, index) => (
          <p key={`text-${index}`} className="motion-arrive">
            <CodeWords text={paragraph} />
          </p>
        ))}
    </div>
  );
}

/** Whether a step's thoughts have anything to show. */
const thought = ({ titled, texts }: StepThoughts) => titled.length > 0 || texts.length > 0;

/** What leads a step: what the agent wrote, in full, else its name, then its detail. A step named after its calls has its sentence for a name. */
function StepLead({ phase, title, renderBlocks }: { phase: WorkPhase; title: string; renderBlocks: RenderBlocks }) {
  const said = phase.narration;
  return (
    <>
      {said ? <div className="work-phase-narration">{renderBlocks([said])}</div> : null}
      {!said && phase.origin !== "summary" ? (
        <p className="work-name" data-said={phase.origin === "narration" || undefined}>
          <CodeWords text={title} />
        </p>
      ) : null}
      {phase.detail ? (
        <p className="work-phase-detail">
          <CodeWords text={phase.detail} />
        </p>
      ) : null}
    </>
  );
}

const PhaseView = memo(function PhaseView({ phase, headline, earlier, settled, message, renderBlocks }: PhaseProps) {
  const live = headline !== null;
  const objects = useMemo(() => workObjects(phase.blocks, earlier ?? phase.blocks, !settled), [phase.blocks, earlier, settled]);
  const acts = useMemo(() => stepLines(phase, objects), [phase, objects]);
  const thoughts = useMemo(() => stepThoughts(phase), [phase]);
  const { rows, alone } = useMemo(() => stepRows(phase, objects), [phase, objects]);
  // A single line already says what the step did; more fold into one sentence once the step is done.
  const sentence = useMemo(() => (acts.length + Number(thought(thoughts)) > 1 ? stepSentence(objects) : null), [acts.length, thoughts, objects]);
  // A step the turn has moved on from folds once nothing of its own still runs: its sentence says what is over.
  const folds = sentence !== null && !live && !objects.some((object) => object.state === "running");
  // What the reader chose stays; until then a finished step is folded.
  const [chosen, setChosen] = useState(false);
  const open = !folds || chosen;
  const seen = useVisited(open);
  const unfolding = useUnfolding(open);
  const bodyId = useId();
  const title = stepTitle(phase, objects);
  const wait = stepWaiting(headline, title, objects);
  return (
    <li className="work-line" data-state={live ? "running" : "done"} data-message={message}>
      <StepLead phase={phase} title={title} renderBlocks={renderBlocks} />
      {folds ? <SentenceRow sentence={sentence} open={open} controls={bodyId} onToggle={() => setChosen(!open)} /> : null}
      <div id={bodyId} hidden={!open} data-unfolding={unfolding || undefined} data-outline={folds || undefined} className="work-opened motion-collapse">
        {open || seen ? <StepLines acts={acts} objects={objects} rolls={live} thoughts={thoughts} live={live && !headline?.thinking} outlined={folds} renderBlocks={renderBlocks} /> : null}
      </div>
      {rows.length ? <div className="work-group-blocks">{renderBlocks(rows)}</div> : null}
      {alone.length ? <div className="work-phase-extras">{renderBlocks(alone)}</div> : null}
      {wait ? <LiveLine headline={wait} /> : null}
    </li>
  );
}, samePhase);

/**
 * Lines as one quiet sentence of what they did, its failures in red; pressing it opens the lines. The chevron ends
 * the sentence, kept with its last words when it wraps.
 */
function SentenceRow({ sentence, open, controls, onToggle }: { sentence: StepSentence; open: boolean; controls: string; onToggle: () => void }) {
  const at = sentence.failed ? sentence.text.length : sentence.text.lastIndexOf(" ") + 1;
  return (
    <button type="button" className="work-sentence" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      <span className="work-sentence-text">
        {sentence.text.slice(0, at)}
        {sentence.failed ? ", " : null}
        <span className="work-sentence-end">
          {sentence.failed ? <span data-tone="bad">{sentence.failed}</span> : sentence.text.slice(at)}
          <ChevronRight size={12} className={cn("work-chevron", open && "rotate-90")} />
        </span>
      </span>
    </button>
  );
}

/** How many of a running step's lines stay in view; the ones before fold into a sentence. */
const KEPT = 3;

/** A step's earliest lines, rolled up to one sentence that opens to them. Nothing while none have rolled. */
function RolledAway({ rolled, children }: { rolled: RolledLines | null; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  // Drawn from their first opening on, so they fold away as they opened.
  const seen = useVisited(open);
  const unfolding = useUnfolding(open);
  const id = useId();
  return (
    <>
      {rolled ? <SentenceRow sentence={rolled.sentence} open={open} controls={id} onToggle={() => setOpen(!open)} /> : null}
      <div id={id} hidden={!rolled || !open} data-unfolding={(rolled && unfolding) || undefined} className="motion-collapse">
        {rolled && seen ? <ol className="work-acts">{children}</ol> : null}
      </div>
    </>
  );
}

/**
 * A step's lines: everything it did, each thing on its own line in the order it happened, its thoughts first. While
 * the step runs the newest line is open; the ones before it have folded to a line each, and once there are more than
 * a few (`rolls`), the earliest that are over to one sentence above the rest. A line the reader has open or is on
 * stays in view, and the lines in view keep their place in the tree as others roll away, so focus stays where it was.
 * Opened from its sentence, the lines are `outlined`: rows in one outline, a hairline between each.
 */
function StepLines({
  acts,
  objects,
  rolls,
  thoughts,
  live,
  outlined,
  renderBlocks,
}: {
  acts: ActLine[];
  objects: WorkObject[];
  rolls: boolean;
  thoughts: StepThoughts;
  live: boolean;
  outlined: boolean;
  renderBlocks: RenderBlocks;
}) {
  const newest = acts[acts.length - 1]?.object;
  const { isOpen, toggle, held, focus } = useOpenLines(live && newest && showsLive(newest) ? newest.id : undefined);
  const rolled = rolls ? rolledLines(acts, objects, KEPT, held) : null;
  const thoughtRow = thought(thoughts) ? (
    <ThoughtRow said={firstThought(thoughts)} took={thoughts.took} open={isOpen(THOUGHTS)} outlined={outlined} onToggle={() => toggle(THOUGHTS)}>
      <StepThoughts titled={thoughts.titled} texts={thoughts.texts} />
    </ThoughtRow>
  ) : null;
  // A finished step that did one thing has that line for its sentence, read as the sentences around it are.
  const said = !live && !outlined && !rolled && acts.length === 1 && !thoughtRow;
  const row = (line: ActLine) => (
    <ActRow
      key={line.object.id}
      line={line}
      open={isOpen(line.object.id)}
      current={live && line === acts[acts.length - 1]}
      outlined={outlined}
      said={said}
      onToggle={() => toggle(line.object.id)}
      focus={focus(line.object.id)}
      renderBlocks={renderBlocks}
    />
  );
  return (
    <>
      <RolledAway rolled={rolled}>
        {thoughtRow}
        {rolled?.lines.map(row)}
      </RolledAway>
      <ol className="work-acts" data-outline={outlined || undefined}>
        {rolled ? null : thoughtRow}
        {(rolled?.kept ?? acts).map(row)}
      </ol>
    </>
  );
}

/** Where a plan's step stands: the one it is on while the turn runs, finished, or still ahead. */
type PlanState = "now" | "done" | "ahead";

const planStates: Record<PlanItem["status"], (live: boolean) => PlanState> = {
  completed: () => "done",
  in_progress: (live) => (live ? "now" : "ahead"),
  pending: () => "ahead",
};

/** A plan step's mark, told apart by its shape: the cube at work on the step it is on, a check once done, a ring ahead. */
function PlanMark({ state }: { state: PlanState }) {
  if (state === "now") return <StateMark motion={threadMarkMotion("working")} label="In progress" />;
  return (
    <span className="work-plan-mark" role="img" aria-label={state === "done" ? "Done" : "Not started"}>
      {state === "done" ? <Check size={14} /> : null}
    </span>
  );
}

/**
 * The agent's plan as a quiet checklist that updates in place: the step it is on is bright and carries the cube at
 * work, the steps ahead wait in a ring, and a finished step goes quiet behind a check in the done colour.
 */
function PlanView({ items, live }: { items: PlanItem[]; live: boolean }) {
  return (
    <li className="work-rail-item work-plan">
      <ol className="work-plan-items">
        {items.map((item, index) => {
          const state = planStates[item.status](live);
          return (
            <li key={index} className="work-plan-item" data-state={state}>
              <PlanMark state={state} />
              <span className="min-w-0">
                <CodeWords text={item.text} />
              </span>
            </li>
          );
        })}
      </ol>
    </li>
  );
}
