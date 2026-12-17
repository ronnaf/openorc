import { everyWords, type AccountsProject } from "@openorc/client";
import { triggerHasTask, type AutomationAction, type AutomationTrigger } from "@openorc/protocol";
import { ChoicePicker } from "../AgentBrief";
import { HarnessLogo } from "../HarnessLogo";
import { ArrowRight, Automation as AutomationMark, CircleReview, Plus, SquarePlus, X } from "../icons";
import { IconButton, Select, TextButton } from "../ui";
import { CheckFields } from "./CheckFields";
import { ProgramFields, type WriterChoice } from "./ProgramFields";
import { TriggerMark } from "./TriggerMark";
import {
  checkMinutes,
  placeOptions,
  placeValue,
  stepFor,
  stepOffered,
  stepOptions,
  triggerFor,
  triggerKey,
  triggerOptions,
  type PlaceOption,
  type RuleDraft,
  type TriggerKey,
} from "../../lib/automation-draft";
import { useRpc } from "../../lib/client";
import { useSpaceProjects } from "../../lib/space-queries";
import "./automations.css";

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** Whether a reviewer app is set up, which an automation's reviews post as; unknown while it is read. */
export function useAppReady(): boolean | undefined {
  const status = useRpc("reviewerApp.get", {}).data;
  return status ? status.app !== null : undefined;
}

/** The projects an automation can be for: the ones with a folder on this computer, where it runs. */
export function useLocalProjects() {
  return (useSpaceProjects(true).data ?? []).filter((project) => project.rootPath);
}

/** A choice of what sets it off, as this one may offer it: one kept to a task waits for no new task, and only a check has the timer. */
const offered = (value: TriggerKey, trigger: AutomationTrigger, taskId: string | null) => !(value === "task_created" && taskId) && (value !== "check" || trigger.kind === "check");

/**
 * What sets it off, on a tile: the kind and what it reads on one line, then a check's command or the program that
 * watches, under the choices.
 */
export function WhenFields({
  draft,
  project,
  writer,
  enabled,
  onChange,
}: {
  draft: RuleDraft;
  project: AccountsProject | undefined;
  writer: WriterChoice;
  /** Whether it is switched on, so its program runs for it rather than being tried. */
  enabled: boolean;
  onChange: (trigger: AutomationTrigger) => void;
}) {
  const { trigger, taskId } = draft;
  return (
    <div className="automation-tile">
      <div className="automation-tile-line">
        <span className="schedule-row-well" aria-hidden="true">
          <TriggerMark trigger={trigger} />
        </span>
        <Select aria-label="What sets it off" value={triggerKey(trigger)} onChange={(event) => onChange(triggerFor(event.target.value as TriggerKey, trigger, taskId))}>
          {triggerOptions.map((option) => (
            <option key={option.value} value={option.value} hidden={!offered(option.value, trigger, taskId)}>
              {option.label}
            </option>
          ))}
        </Select>
        {trigger.kind === "pull_request" && !taskId ? (
          <Select aria-label="Which pull requests" value={trigger.scope} onChange={(event) => onChange({ ...trigger, scope: event.target.value as typeof trigger.scope })}>
            <option value="ours">From your threads</option>
            <option value="any">Any in the repository</option>
          </Select>
        ) : null}
        {trigger.kind === "check" ? (
          <Select aria-label="How often the check runs" value={trigger.everyMinutes} onChange={(event) => onChange({ ...trigger, everyMinutes: Number(event.target.value) })}>
            {[...new Set([...checkMinutes, trigger.everyMinutes])].map((minutes) => (
              <option key={minutes} value={minutes}>
                {sentence(everyWords(minutes))}
              </option>
            ))}
          </Select>
        ) : null}
      </div>
      {trigger.kind === "check" || trigger.kind === "program" ? (
        <div className="automation-tile-more">
          {trigger.kind === "check" ? <CheckFields trigger={trigger} projectId={draft.projectId} onChange={onChange} /> : null}
          {trigger.kind === "program" ? <ProgramFields trigger={trigger} project={project} writer={writer} enabled={enabled} onChange={onChange} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A step's mark: the agent it starts, a review, a move, or a new task. */
function StepMark({ step }: { step: AutomationAction }) {
  if (step.kind === "agent") return step.choice ? <HarnessLogo id={step.choice.agent} size={16} /> : <AutomationMark size={16} />;
  if (step.kind === "review") return <CircleReview size={16} />;
  return step.kind === "move" ? <ArrowRight size={16} /> : <SquarePlus size={16} />;
}

/**
 * One step on its tile: what it does and what that needs on one line, the model it runs on at the line's end, and an
 * agent's brief under it. A review posts as the reviewer app; a task is put in a place on the board.
 */
function StepTile({
  step,
  trigger,
  places,
  project,
  hasTask,
  onChange,
  onRemove,
}: {
  step: AutomationAction;
  trigger: AutomationTrigger;
  places: readonly PlaceOption[];
  project: AccountsProject | undefined;
  /** Whether there is a task when this step runs, which decides whose model an agent left without one takes. */
  hasTask: boolean;
  onChange: (step: AutomationAction) => void;
  onRemove: (() => void) | null;
}) {
  return (
    <div className="automation-tile automation-step">
      <div className="automation-tile-line">
        <span className="schedule-row-well" aria-hidden="true">
          <StepMark step={step} />
        </span>
        <Select aria-label="What the step does" value={step.kind} onChange={(event) => onChange(stepFor(event.target.value as AutomationAction["kind"], step))}>
          {stepOptions.map((option) => (
            <option key={option.value} value={option.value} hidden={!stepOffered(option.value, trigger)}>
              {option.label}
            </option>
          ))}
        </Select>
        {step.kind === "review" ? <span className="automation-form-word">as your reviewer app</span> : null}
        {step.kind === "move" || step.kind === "task" ? (
          <>
            <span className="automation-form-word">{step.kind === "move" ? "to" : "in"}</span>
            <Select
              aria-label="Where the task goes"
              value={placeValue(step, places)}
              onChange={(event) => onChange({ ...step, ...places.find((option) => option.value === event.target.value)!.place })}
            >
              {places.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </>
        ) : null}
        {step.kind === "agent" || step.kind === "review" ? (
          <ChoicePicker
            choice={step.choice}
            onChoice={(choice) => onChange({ ...step, choice })}
            project={project}
            sameLabel={hasTask && step.kind === "agent" ? "The task's model" : "Your usual model"}
          />
        ) : null}
        {onRemove ? (
          <IconButton size="sm" className="automation-step-remove" aria-label="Remove step" onClick={onRemove}>
            <X size={15} />
          </IconButton>
        ) : null}
      </div>
      {step.kind === "agent" ? (
        <textarea
          className="automation-brief native-field"
          aria-label="What the agent is told"
          rows={2}
          maxLength={8000}
          value={step.prompt}
          placeholder="Tell the agent what to do. It is also told what happened."
          onChange={(event) => onChange({ ...step, prompt: event.target.value })}
        />
      ) : null}
    </div>
  );
}

/** The steps in order, up to four, each on its tile and removable while another is left. */
export function StepsFields({ draft, project, onChange }: { draft: RuleDraft; project: AccountsProject | undefined; onChange: (actions: AutomationAction[]) => void }) {
  const columns = useRpc("board.columns", { projectId: draft.projectId }, { enabled: Boolean(draft.projectId) });
  const places = placeOptions(columns.data ?? []);
  const { actions } = draft;
  // A step has a task when the trigger brings one, or a step before it made one.
  const taskAt = (index: number) => triggerHasTask(draft.trigger, draft.taskId) || actions.slice(0, index).some((step) => step.kind === "task");
  return (
    <div className="automation-steps">
      {actions.map((step, index) => (
        <StepTile
          key={index}
          step={step}
          trigger={draft.trigger}
          places={places}
          project={project}
          hasTask={taskAt(index)}
          onChange={(next) => onChange(actions.map((each, place) => (place === index ? next : each)))}
          onRemove={actions.length > 1 ? () => onChange(actions.filter((_, place) => place !== index)) : null}
        />
      ))}
      {actions.length < 4 ? (
        <TextButton className="automation-add" onClick={() => onChange([...actions, { kind: "agent", prompt: "", choice: null }])}>
          <Plus size={16} /> Add a step
        </TextButton>
      ) : null}
    </div>
  );
}
