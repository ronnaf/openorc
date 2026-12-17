import { Menu } from "@base-ui/react/menu";
import { READY_MADE_AUTOMATIONS, type Automation, type BoardColumn, type Project, type ReadyMadeAutomation, type Schedule } from "@openorc/protocol";
import { useState } from "react";
import { HarnessLogo } from "../components/HarnessLogo";
import { Automation as AutomationMark, CalendarClock, Columns2, Plus, ChevronRight } from "../components/icons";
import { menuItem, menuPopup, submenuPosition } from "../components/menu";
import { ProjectMenuItems } from "../components/ProjectMenuItems";
import { Button, StatusDot, Switch, TextButton } from "../components/ui";
import { CoversPreview } from "../lib/browser-preview";
import { useRpc, useRpcMutation } from "../lib/client";
import { modelLabel } from "../lib/model-effort-label";
import { useLayout } from "../lib/layout";
import { useRouter } from "../lib/router";
import { useTasksView } from "../lib/tasks-view";
import { floatingGround } from "../lib/use-anchor-ground";
import { TriggerMark } from "../components/automations/TriggerMark";
import "./schedules.css";

/**
 * A project's board, open on the settings of the column whose agent is set up there: the column named, else the first
 * working column, so the agent's words are written at once.
 */
export function openBoard(projectId: string, columnId: string | null = null): void {
  useLayout.getState().setWorkspace(projectId);
  useTasksView.getState().setView("board");
  useTasksView.getState().setUpAgent({ projectId, columnId });
  useRouter.getState().navigate({ view: "tasks" });
}

/** A column's agent among the automations: the column a card arrives in, the model it runs on, and its switch. It opens the board it belongs to. */
export function ColumnJobRow({ column, projectName }: { column: BoardColumn; projectName?: string | undefined }) {
  const flip = useRpcMutation("board.switchJob");
  const models = useRpc("agents.models", {}, { staleTime: 5 * 60_000 }).data;
  const choice = column.job?.choice;
  return (
    <div data-job={column.id} className="schedule-row" data-tone={column.jobEnabled ? undefined : "off"}>
      <div className="schedule-row-line">
        <button type="button" onClick={() => openBoard(column.projectId, column.id)} className="schedule-row-open">
          <span className="schedule-row-well" aria-hidden="true">
            {choice ? <HarnessLogo id={choice.agent} size={16} /> : <Columns2 size={16} />}
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="schedule-row-name truncate">{column.name}</span>
            <span className="schedule-when truncate">
              When a card arrives
              <span className="automation-row-arrow"> → </span>
              {choice ? modelLabel(choice, models) : "An agent"}
              {projectName ? ` · ${projectName}` : null}
            </span>
          </span>
        </button>
        <span className="automation-row-state tabular" data-tone={column.jobEnabled ? "ok" : "off"}>
          {column.jobEnabled ? <StatusDot tone="ok" /> : null}
          {column.jobEnabled ? "Watching" : "Paused"}
        </span>
        <Switch
          size="sm"
          aria-label={column.jobEnabled ? `Pause ${column.name}` : `Resume ${column.name}`}
          checked={column.jobEnabled}
          disabled={flip.isPending}
          onChange={() => flip.mutate({ columnId: column.id, enabled: !column.jobEnabled })}
        />
      </div>
      {flip.error ? (
        <p className="schedule-row-note text-bad" role="alert">
          {flip.error.message}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A column's agent is set up on its project's board. With that project in scope the item goes there; with every project
 * in scope it first asks which, from the projects with a folder on this computer, where boards keep their own columns.
 */
function ColumnAgentItem({ projectId, projects }: { projectId: string | null; projects: readonly Project[] }) {
  const label = "When a card arrives in a column";
  const here = projects.find((project) => project.id === projectId);
  if (here || projects.length === 0)
    return (
      <Menu.Item className={menuItem} disabled={!here} onClick={() => here && openBoard(here.id)}>
        <span className="flex-1">{label}</span>
      </Menu.Item>
    );
  return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger className={menuItem}>
        <span className="flex-1">{label}</span>
        <ChevronRight size={14} />
      </Menu.SubmenuTrigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner {...submenuPosition} className="z-40">
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <ProjectMenuItems projects={projects} onSelect={openBoard} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  );
}

/** New automation, as a menu of the three ways one is made: a rule, a column's agent on a board, or a prompt on a timer. */
export function NewAutomationMenu({
  disabled,
  projectId,
  boardProjects,
  onRule,
  onSchedule,
}: {
  disabled: boolean;
  projectId: string | null;
  /** The projects whose boards keep their own columns: the ones with a folder on this computer. */
  boardProjects: readonly Project[];
  onRule: () => void;
  onSchedule: () => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger render={<Button variant="primary" size="lg" className="pl-2.5" disabled={disabled} />}>
        <Plus size={16} /> New automation
      </Menu.Trigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={6} align="end" className="z-40" collisionPadding={8}>
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <Menu.Item className={menuItem} onClick={onRule}>
              <span className="flex-1">When something happens</span>
            </Menu.Item>
            <ColumnAgentItem projectId={projectId} projects={boardProjects} />
            <Menu.Item className={menuItem} onClick={onSchedule}>
              <span className="flex-1">On a schedule</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function ReadyMadeMark({ made }: { made: ReadyMadeAutomation }) {
  if (made.kind === "rule") return <TriggerMark trigger={made.trigger} />;
  return made.kind === "schedule" ? <CalendarClock size={16} /> : <AutomationMark size={16} />;
}

type Board = Extract<ReadyMadeAutomation, { kind: "board" }>;
type Timed = Extract<ReadyMadeAutomation, { kind: "schedule" }>;
type Rule = Extract<ReadyMadeAutomation, { kind: "rule" }>;

/** The tray's order: what waits for something to happen, then a board's columns, then what runs on a timer. */
const TRAY_ORDER: readonly ReadyMadeAutomation["kind"][] = ["rule", "board", "schedule"];
const READY_MADE = [...READY_MADE_AUTOMATIONS].sort((a, b) => TRAY_ORDER.indexOf(a.kind) - TRAY_ORDER.indexOf(b.kind));
/** How many the tray shows until all are asked for. */
const TRAY_SHOWN = 3;

/**
 * The automations the app offers ready to add, under the box, for the project the question names. It shows the first
 * few that project has not added, and all of them when asked or while nothing is set up. A rule opens as a new
 * automation, filled in; one on a timer opens its form, filled in; one for the board adds its columns at once.
 */
export function ReadyMadeTray({
  projectId,
  jobs,
  rules,
  schedules,
  open,
  onRule,
  onSchedule,
}: {
  projectId: string | null;
  /** The columns that start an agent, to say which ready-made ones a board already has. */
  jobs: readonly BoardColumn[];
  /** The automations and schedules already kept, to say which the project has. */
  rules: readonly Automation[];
  schedules: readonly Schedule[];
  /** Whether every one shows from the start, as when nothing is set up yet. */
  open: boolean;
  onRule: (made: Rule) => void;
  onSchedule: (made: Timed) => void;
}) {
  const add = useRpcMutation("board.addReadyMade");
  const [all, setAll] = useState(false);
  const onBoard = (made: Board) => made.columns.every((column) => jobs.some((job) => job.projectId === projectId && job.name.toLowerCase() === column.name.toLowerCase()));
  const added = (made: ReadyMadeAutomation) => {
    if (made.kind === "board") return onBoard(made);
    if (made.kind === "rule") return rules.some((rule) => rule.projectId === projectId && rule.name === made.name);
    return schedules.some((schedule) => schedule.projectId === projectId && schedule.title === made.name);
  };
  const expanded = open || all;
  const shown = expanded ? READY_MADE : READY_MADE.filter((made) => !added(made)).slice(0, TRAY_SHOWN);
  const choose = (made: ReadyMadeAutomation) => {
    if (!projectId) return;
    if (made.kind === "board") add.mutate({ projectId, id: made.id });
    else if (made.kind === "rule") onRule(made);
    else onSchedule(made);
  };
  return (
    <div className="automations-ready">
      <div className="automations-ready-head">
        <span>Ready-made</span>
        {open ? null : (
          <TextButton className="automations-ready-all" onClick={() => setAll(!all)}>
            {all ? "Fewer" : `All ${READY_MADE.length}`}
          </TextButton>
        )}
      </div>
      {shown.map((made) => {
        const done = added(made);
        return (
          <button key={made.id} type="button" className="automations-ready-row" disabled={!projectId || done || add.isPending} onClick={() => choose(made)}>
            <span className="automations-ready-mark" aria-hidden="true">
              <ReadyMadeMark made={made} />
            </span>
            <span className="automations-ready-name">{made.name}</span>
            <span className="automations-ready-what">{made.what}</span>
            {done ? <span className="automations-ready-added">Added</span> : <Plus size={16} className="automations-ready-add" aria-hidden="true" />}
          </button>
        );
      })}
      {add.error ? (
        <p className="automations-describe-error px-2.5 pt-1" role="alert">
          {add.error.message}
        </p>
      ) : null}
    </div>
  );
}
