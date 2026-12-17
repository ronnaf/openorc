import { useSpaceProjects } from "../lib/space-queries";
import { useSpaceNavigation } from "../lib/space-navigation";
import {
  ExecutionMode,
  executionMode,
  executionModeAvailable,
  executionModeNote,
  executionModePresentation,
  executionModeSettings,
  harnessName,
  type Automation,
  type Schedule,
  type WorkspaceMode,
} from "@openorc/protocol";
import { useState, type ReactNode } from "react";
import { ClaudeAccountPicker } from "../components/ClaudeAccountPicker";
import { ArrowUp } from "../components/icons";
import { ComposerModelPicker, ModelPicker } from "../components/ModelPicker";
import { ProjectPicker } from "../components/ProjectPicker";
import { ScopedTitle } from "../components/ScopedTitle";
import { TopBar } from "../components/TopBar";
import { Button, Dialog, Field, Input, Select, Textarea, Tooltip } from "../components/ui";
import { useRpc, useRpcMutation } from "../lib/client";
import { focusedProject, useLayout } from "../lib/layout";
import { ClaudeAccountScope } from "../lib/claude-account";
import { useRouter } from "../lib/router";
import { useScheduleEditor, type SchedulePreset } from "../lib/use-schedule-editor";
import { AutomationRow, DescribedRow } from "./automation-rule-rows";
import { ColumnJobRow, NewAutomationMenu, ReadyMadeTray } from "./automation-rows";
import { intervalLabel, intervals, ScheduleRow } from "./schedule-row";
import "./pages.css";
import "./automations-page.css";

function scheduleSubmitLabel(pending: boolean, existing: boolean): string {
  if (pending) return "Saving…";
  return existing ? "Save" : "Create";
}

/** A schedule's form that is open: for a kept one, or a new one that may start filled in. */
type Editing = { schedule: Schedule | null; preset?: SchedulePreset | undefined };

const NO_FOLDER = "Add a project with a folder on this Mac to automate it.";

/** The automations, schedules and column jobs of the project in scope, or of every project of the space, and the ones being drafted. */
function useAutomations(projectId: string | null) {
  const spaceId = useSpaceNavigation((state) => state.current);
  const projects = useSpaceProjects(true);
  const scope = projectId ? { projectId } : {};
  const schedules = useRpc("schedules.list", scope);
  const jobs = useRpc("board.jobs", scope);
  const rules = useRpc("automations.list", scope);
  const described = useRpc("automations.described", scope);
  const inSpace = (id: string) => !spaceId || Boolean(projects.data?.some((project) => project.id === id));
  const queries = [schedules, jobs, rules, described, projects];
  return {
    projects: projects.data ?? [],
    schedules: (schedules.data ?? []).filter((schedule) => !schedule.retiredTeam && inSpace(schedule.projectId)),
    jobs: (jobs.data ?? []).filter((column) => inSpace(column.projectId)),
    rules: (rules.data ?? []).filter((automation) => inSpace(automation.projectId)),
    described: (described.data ?? []).filter((draft) => inSpace(draft.projectId)),
    loading: schedules.isLoading || jobs.isLoading || rules.isLoading,
    error: queries.find((query) => query.error)?.error?.message ?? null,
    retry: () => queries.forEach((query) => void query.refetch()),
  };
}

/**
 * The box to describe an automation in the person's own words, for an agent to draft in a thread of its own, over the
 * tray of ready-made ones. Enter sends; the drafting shows at the top of the list.
 */
function DescribeBox({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const [words, setWords] = useState("");
  const describe = useRpcMutation("automations.describe");
  const said = words.trim();
  const send = () => {
    if (!said || !projectId || describe.isPending) return;
    describe.mutate({ projectId, words: said, choice: null }, { onSuccess: () => setWords("") });
  };
  return (
    <section className="automations-describe" aria-label="Describe an automation">
      <div className="composer-shell">
        <textarea
          className="automations-describe-input native-field"
          rows={2}
          maxLength={2000}
          aria-label="Describe an automation"
          value={words}
          disabled={!projectId}
          placeholder={projectId ? "When a pull request merges, add it to the changelog" : NO_FOLDER}
          onChange={(event) => setWords(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            send();
          }}
        />
        <div className="automations-describe-bar">
          {describe.error ? (
            <p className="automations-describe-error" role="alert">
              {describe.error.message}
            </p>
          ) : null}
          <Tooltip label="Draft it">
            <button type="button" className="composer-send" aria-label="Draft it" disabled={!said || !projectId || describe.isPending} onClick={send}>
              <ArrowUp size={18} />
            </button>
          </Tooltip>
        </div>
      </div>
      {children}
    </section>
  );
}

/** The rows of the list: what is being drafted, the drafts agents wrote, what runs, then what is paused. */
function listRows({
  rules,
  schedules,
  jobs,
  described,
  projectName,
  onSchedule,
}: Pick<ReturnType<typeof useAutomations>, "rules" | "schedules" | "jobs" | "described"> & { projectName: (id: string) => string | undefined; onSchedule: (schedule: Schedule) => void }): ReactNode[] {
  const rule = (automation: Automation) => <AutomationRow key={automation.id} automation={automation} projectName={projectName(automation.projectId)} />;
  const kept = rules.filter((automation) => !automation.proposed);
  const shelf = (on: boolean) => [
    ...kept.filter((automation) => automation.enabled === on).map(rule),
    ...schedules
      .filter((schedule) => schedule.enabled === on)
      .map((schedule) => <ScheduleRow key={schedule.id} schedule={schedule} projectName={projectName(schedule.projectId)} onEdit={() => onSchedule(schedule)} />),
    ...jobs.filter((column) => column.jobEnabled === on).map((column) => <ColumnJobRow key={column.id} column={column} projectName={projectName(column.projectId)} />),
  ];
  return [
    ...described.map((draft) => <DescribedRow key={draft.threadId} described={draft} projectName={projectName(draft.projectId)} />),
    ...rules.filter((automation) => automation.proposed).map(rule),
    ...shelf(true),
    ...shelf(false),
  ];
}

/** The project the question names: the sidebar's, else the one chosen here, else the first. */
function questionProject(local: readonly { id: string }[], focused: string | null, asked: string | null): string | null {
  return local.find((project) => project.id === focused)?.id ?? local.find((project) => project.id === asked)?.id ?? local[0]?.id ?? null;
}

/**
 * Everything that starts work by itself. The page asks what should run on its own in a project, to be described in
 * words for an agent to draft or picked from the ready-made ones, then lists the automations, schedules and column
 * agents of the project in scope, or of every project.
 */
export function Scheduled() {
  const focused = useLayout(focusedProject);
  const { projects, schedules, jobs, rules, described, loading, error, retry } = useAutomations(focused);
  const local = projects.filter((project) => project.rootPath);
  // Choosing the question's project brings a focused sidebar along.
  const [asked, setAsked] = useState<string | null>(null);
  const question = questionProject(local, focused, asked);
  const ask = (id: string) => {
    useLayout.getState().followProject(id);
    setAsked(id);
  };
  const [editing, setEditing] = useState<Editing | null>(null);
  const projectName = (id: string) => (focused ? undefined : projects.find((project) => project.id === id)?.name);
  const newRule = (made?: string) => question && useRouter.getState().navigate({ view: "newautomation", projectId: question, ...(made ? { made } : {}) });
  const rows = listRows({ rules, schedules, jobs, described, projectName, onSchedule: (schedule) => setEditing({ schedule }) });
  return (
    <>
      <TopBar actions={<NewAutomationMenu disabled={projects.length === 0} projectId={focused} boardProjects={local} onRule={() => newRule()} onSchedule={() => setEditing({ schedule: null })} />}>
        <ScopedTitle>Automations</ScopedTitle>
      </TopBar>
      <div className="automations-scroll">
        <div className="automations-column">
          <h1 className="automations-question">
            What should run on its own
            {question ? (
              <>
                {" in "}
                <span className="new-thread-question-name">
                  <ProjectPicker projectId={question} projects={local} onProject={ask} />?
                </span>
              </>
            ) : (
              "?"
            )}
          </h1>
          <DescribeBox projectId={question}>
            <ReadyMadeTray
              projectId={question}
              jobs={jobs}
              rules={rules}
              schedules={schedules}
              open={!loading && rows.length === 0}
              onRule={(made) => newRule(made.id)}
              onSchedule={(made) => setEditing({ schedule: null, preset: { name: made.name, prompt: made.prompt, everyMinutes: made.everyMinutes } })}
            />
          </DescribeBox>
          {error ? (
            <div className="mt-4 text-sm text-bad" role="alert">
              {error}{" "}
              <Button size="sm" onClick={retry}>
                Retry
              </Button>
            </div>
          ) : null}
          {loading ? <p className="mt-9 text-sm text-ink-3">Loading automations…</p> : null}
          {rows.length > 0 ? (
            <section aria-labelledby="automations-list-heading">
              <h2 id="automations-list-heading" className="automation-heading automations-list-heading">
                Your automations <span className="tabular text-ink-4">{rows.length}</span>
              </h2>
              <div className="schedule-tile">{rows}</div>
            </section>
          ) : null}
        </div>
      </div>
      {editing ? (
        <ScheduleDialog
          key={editing.schedule ? `${editing.schedule.id}:${editing.schedule.version}` : `new:${editing.preset?.name ?? ""}`}
          schedule={editing.schedule}
          latest={editing.schedule ? schedules.find((item) => item.id === editing.schedule!.id) : undefined}
          projectId={question ?? projects[0]?.id ?? ""}
          preset={editing.schedule ? undefined : editing.preset}
          onReload={(schedule) => setEditing({ schedule })}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

/** Where a solo schedule's runs work. A worktree waits until the project can branch. */
function ScheduleWorkspaceField(props: { value: WorkspaceMode; worktreeBlocked: boolean; disabled: boolean; onChange: (value: WorkspaceMode) => void }) {
  return (
    <Field label="Works in">
      <Select value={props.value} disabled={props.disabled} onChange={(event) => props.onChange(event.target.value as WorkspaceMode)}>
        <option value="worktree" disabled={props.worktreeBlocked}>
          A fresh worktree
        </option>
        <option value="current">The checkout</option>
      </Select>
    </Field>
  );
}

type ScheduleDialogProps = { schedule: Schedule | null; latest?: Schedule; projectId: string; preset?: SchedulePreset | undefined; onReload: (schedule: Schedule) => void; onClose: () => void };

function ScheduleDialog({ schedule, latest, projectId, preset, onReload, onClose }: ScheduleDialogProps) {
  const {
    fields: { claudeAccountId, project, title, prompt, minutes, mode, permission, workspace, worktreeBlocked },
    target: { usesClaude, selection: target, choice },
    resources: { accounts, projects },
    status: { pending, conflict, projectIssue, targetIssue, error, permissionReady },
    actions: { setAccount, setProject, setTitle, setPrompt, setMinutes, setMode, setPermission, setWorkspace, chooseModel, changeSettings, submit },
  } = useScheduleEditor(schedule, latest, projectId, onClose, preset);
  const picker = <ModelPicker value={choice} onChange={chooseModel} showEffort={false} disabled={pending} />;

  return (
    <ClaudeAccountScope id={claudeAccountId}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !pending) onClose();
        }}
        title={schedule ? "Edit schedule" : "New schedule"}
        width={560}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {schedule ? (
            <p className="text-sm text-ink-3 mb-3">{projects.data?.find((item) => item.id === project)?.name ?? "Saved project"}</p>
          ) : (
            <Field label="Project">
              <Select aria-label="Schedule project" value={project} disabled={pending} onChange={(event) => setProject(event.target.value)}>
                {!projects.data?.some((item) => item.id === project) ? <option value={project}>{project ? "Unavailable project" : "Choose a project"}</option> : null}
                {(projects.data ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {usesClaude ? <ClaudeAccountPicker accounts={accounts} value={claudeAccountId} onChange={setAccount} disabled={pending} /> : null}
          <Field label="Name">
            <Input autoFocus value={title} disabled={pending} onChange={(event) => setTitle(event.target.value)} placeholder="Nightly dependency check" />
          </Field>
          <Field label="Prompt" hint="Sent as the first message of a new thread each time.">
            <Textarea
              rows={4}
              value={prompt}
              disabled={pending}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="Look for outdated dependencies with known vulnerabilities and propose one task per upgrade worth doing."
            />
          </Field>
          <div className="grid grid-cols-2 items-start gap-3">
            <Field label="Runs">
              <Select value={minutes} disabled={pending} onChange={(event) => setMinutes(Number(event.target.value))}>
                {!intervals.some((item) => item.minutes === minutes) ? <option value={minutes}>{intervalLabel(minutes)}</option> : null}
                {intervals.map((item) => (
                  <option key={item.minutes} value={item.minutes}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="min-w-0 mb-3">
              <p className="text-sm text-ink-3 mb-1.5">Model</p>
              {choice ? <ComposerModelPicker value={choice} onChange={changeSettings} onSelectModel={chooseModel} disabled={pending} settingsDisabled={pending} /> : picker}
              {target.kind === "legacy" && target.model === null ? <p className="text-xs text-ink-3 mt-1">{harnessName(target.agent)} provider default is saved.</p> : null}
            </div>
            <Field label="Mode">
              <Select
                value={executionMode(mode, permission)}
                disabled={pending || !permissionReady}
                onChange={(event) => {
                  const next = executionModeSettings(event.target.value as ExecutionMode);
                  setMode(next.mode);
                  setPermission(next.permissionMode);
                }}
              >
                {ExecutionMode.options.map((value) => (
                  <option key={value} value={value} hidden={!executionModeAvailable(choice?.agent, value)}>
                    {executionModePresentation(choice?.agent, value).label}
                  </option>
                ))}
              </Select>
              <p className="mt-2 text-xs text-ink-3">{executionModeNote(choice?.agent, executionMode(mode, permission))}</p>
            </Field>
            <ScheduleWorkspaceField value={workspace} worktreeBlocked={worktreeBlocked} disabled={pending} onChange={setWorkspace} />
          </div>

          {projectIssue || targetIssue ? (
            <p className="text-sm text-warn mb-3" role="status">
              {projectIssue ?? targetIssue}
            </p>
          ) : null}
          {conflict && latest ? (
            <div className="text-sm text-warn mb-3" role="status">
              This schedule changed elsewhere. Your draft is kept.{" "}
              <Button size="sm" disabled={pending} onClick={() => onReload(latest)}>
                Load saved schedule
              </Button>
            </div>
          ) : null}
          {error ? (
            <p className="text-sm text-bad mb-3 break-words" role="alert">
              {error} Your draft is kept in this editor.
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={pending || !permissionReady || Boolean(projectIssue) || Boolean(targetIssue) || !title.trim() || !prompt.trim()}>
              {scheduleSubmitLabel(pending, Boolean(schedule))}
            </Button>
          </div>
        </form>
      </Dialog>
    </ClaudeAccountScope>
  );
}
