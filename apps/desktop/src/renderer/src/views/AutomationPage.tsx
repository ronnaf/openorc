import { Menu } from "@base-ui/react/menu";
import { READY_MADE_AUTOMATIONS, harnessShortName, type Automation, type ReadyMadeAutomation } from "@openorc/protocol";
import { keepPreviousData } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { StepsFields, useAppReady, useLocalProjects, WhenFields } from "../components/automations/AutomationFields";
import { useWriterChoice } from "../components/automations/ProgramFields";
import { MoreHorizontal } from "../components/icons";
import { menuItemDanger, menuPopup } from "../components/menu";
import { PageCrumbs } from "../components/PageTitle";
import { TopBar } from "../components/TopBar";
import { Button, IconButton, Switch, Tooltip } from "../components/ui";
import { draftComplete, draftOf, draftProblem, newDraft, type RuleDraft } from "../lib/automation-draft";
import { CoversPreview } from "../lib/browser-preview";
import { useRpc, useRpcMutation } from "../lib/client";
import { openThread, useRouter, type Route } from "../lib/router";
import { floatingGround } from "../lib/use-anchor-ground";
import { AutomationPulse, AutomationRunList } from "./automation-runs";
import "./automations-page.css";

type Fresh = Extract<Route, { view: "newautomation" }>;

/** How many runs the page lists at first, and how many more each Show more adds. */
const RUNS_PAGE = 20;
const NO_FOLDER = "Automations run in a project with a folder on this Mac.";

const toAutomations = () => useRouter.getState().navigate({ view: "scheduled" });

/** The page's frame: Automations / its name in the bar, with its actions, over its column. */
function PageFrame({ name, actions, children }: { name: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <TopBar actions={actions}>
        <PageCrumbs parent="Automations" onParent={toAutomations}>
          <span className="truncate">{name}</span>
        </PageCrumbs>
      </TopBar>
      <div className="automations-scroll">
        <div className="automations-column automation-page">{children}</div>
      </div>
    </>
  );
}

/** More: what leaves the page, Delete. */
function MoreMenu({ disabled, onDelete }: { disabled: boolean; onDelete: () => void }) {
  return (
    <Menu.Root>
      <Tooltip label="More">
        <Menu.Trigger render={<IconButton aria-label="More" disabled={disabled} />}>
          <MoreHorizontal size={16} />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={6} align="end" className="z-40" collisionPadding={8}>
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            <Menu.Item className={menuItemDanger} onClick={onDelete}>
              Delete automation
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Where it stands beside its project: its switch, or that it is a draft an agent wrote, or new. */
function StateWords({ automation, busy, onSwitch }: { automation: Automation | null; busy: boolean; onSwitch: (enabled: boolean) => void }) {
  if (!automation) return <span>New</span>;
  if (automation.proposed) return <span className="text-attention">Draft</span>;
  return (
    <>
      <Switch
        size="sm"
        aria-label={automation.enabled ? `Pause ${automation.name}` : `Resume ${automation.name}`}
        checked={automation.enabled}
        disabled={busy}
        onChange={() => onSwitch(!automation.enabled)}
      />
      <span>{automation.enabled ? "On" : "Paused"}</span>
    </>
  );
}

/** Who wrote a draft, and the thread they wrote it in while it is there. */
function DraftedBy({ madeBy }: { madeBy: NonNullable<Automation["madeBy"]> }) {
  const { threadId, threadTitle } = madeBy;
  return (
    <span className="min-w-0 truncate">
      Drafted by {harnessShortName(madeBy.agent)}
      {threadId ? (
        <>
          {" in "}
          <button type="button" className="automation-page-thread" onClick={() => openThread(threadId)}>
            {threadTitle}
          </button>
        </>
      ) : null}
    </span>
  );
}

/** "When", naming the task for an automation kept to one. */
function WhenHeading({ taskId }: { taskId: string | null }) {
  const task = useRpc("tasks.get", { id: taskId ?? "" }, { enabled: Boolean(taskId) });
  return (
    <h2 id="automation-when" className="automation-heading">
      {taskId ? `When, on ${task.data?.title ?? "this task"}` : "When"}
    </h2>
  );
}

/** A draft's project among those with a folder on this Mac, and whether the draft can be kept: what rules it out, in words. */
function useDraftStanding(draft: RuleDraft) {
  const projects = useLocalProjects();
  const project = projects.find((each) => each.id === draft.projectId);
  const appReady = useAppReady();
  const ruledOut = draftProblem(draft, appReady) ?? (projects.length > 0 && !project ? NO_FOLDER : null);
  return { project, ruledOut, ready: Boolean(project) && draftComplete(draft) && !ruledOut };
}

/**
 * What the page does with its automation: keeps the draft, turns it on, switches it, removes it. `busy` while any of
 * that runs, and `error` says why the last of it failed.
 */
function useAutomationWrites({
  automation,
  draft,
  edits,
  setEdits,
  writer,
}: {
  automation: Automation | null;
  draft: RuleDraft;
  edits: RuleDraft | null;
  setEdits: (edits: RuleDraft | null) => void;
  writer: ReturnType<typeof useWriterChoice>;
}) {
  const save = useRpcMutation("automations.save");
  const flip = useRpcMutation("automations.switch");
  const remove = useRpcMutation("automations.remove");
  const write = useRpcMutation("automations.writeTrigger");

  /** The draft kept as it stands. A new program is set to be written first, and keeps its folder from then. */
  const keep = async (): Promise<Automation> => {
    let { trigger } = draft;
    if (trigger.kind === "program" && !trigger.id) {
      if (!writer.choice) throw new Error("Choose the model that writes its program.");
      const { id } = await write.mutateAsync({ projectId: draft.projectId, what: trigger.what.trim(), choice: writer.choice });
      trigger = { ...trigger, id };
      setEdits({ ...draft, trigger });
    }
    return save.mutateAsync({ ...draft, trigger, name: draft.name.trim(), ...(automation ? { id: automation.id } : {}) });
  };
  const act = (work: () => Promise<unknown>) => void work().catch(() => undefined);
  const turnOn = () =>
    act(async () => {
      if (!automation) {
        // Kept, it opens as its own page in place of the new one's, which Back then skips.
        const saved = await keep();
        return useRouter.getState().show({ view: "automation", automationId: saved.id });
      }
      if (edits) await keep();
      setEdits(null);
      await flip.mutateAsync({ id: automation.id, enabled: true });
    });
  const saveEdits = () =>
    act(async () => {
      await keep();
      setEdits(null);
    });
  const removeIt = () => automation && act(() => remove.mutateAsync({ id: automation.id }).then(toAutomations));
  return {
    busy: save.isPending || flip.isPending || remove.isPending || write.isPending,
    error: write.error?.message ?? save.error?.message ?? flip.error?.message ?? remove.error?.message,
    turnOn,
    saveEdits,
    removeIt,
    switchTo: (enabled: boolean) => automation && flip.mutate({ id: automation.id, enabled }),
  };
}

/**
 * The bar's actions. A new one, or a draft an agent wrote, is turned on, and the draft can be dismissed; a kept one's
 * changes wait to be saved or discarded, beside More.
 */
function PageActions({
  automation,
  edited,
  busy,
  ready,
  onTurnOn,
  onSave,
  onDiscard,
  onRemove,
}: {
  automation: Automation | null;
  edited: boolean;
  busy: boolean;
  ready: boolean;
  onTurnOn: () => void;
  onSave: () => void;
  onDiscard: () => void;
  onRemove: () => void;
}) {
  if (!automation || automation.proposed)
    return (
      <>
        {automation ? (
          <Button size="lg" disabled={busy} onClick={onRemove}>
            Dismiss
          </Button>
        ) : null}
        <Button size="lg" variant="primary" disabled={busy || !ready} onClick={onTurnOn}>
          Turn on
        </Button>
      </>
    );
  return (
    <>
      {edited ? (
        <>
          <Button size="lg" disabled={busy} onClick={onDiscard}>
            Discard
          </Button>
          <Button size="lg" variant="primary" disabled={busy || !ready} onClick={onSave}>
            Save
          </Button>
        </>
      ) : null}
      <MoreMenu disabled={busy} onDelete={onRemove} />
    </>
  );
}

/**
 * One automation, or a new one, as a page: its name over where it stands and its project, how it is doing, what sets
 * it off and what it does, edited in place, then its runs. A new one, or a draft an agent wrote, is turned on from the
 * bar; a kept one's changes wait there to be saved or discarded.
 */
function AutomationEditor({ automation, fresh }: { automation: Automation | null; fresh: Fresh | undefined }) {
  const [edits, setEdits] = useState<RuleDraft | null>(() => {
    if (automation || !fresh) return null;
    const made = READY_MADE_AUTOMATIONS.find((each): each is Extract<ReadyMadeAutomation, { kind: "rule" }> => each.kind === "rule" && each.id === fresh.made);
    return newDraft(fresh.projectId, { ...(made ? { made } : {}), ...(fresh.taskId ? { taskId: fresh.taskId } : {}) });
  });
  const draft = edits ?? draftOf(automation!);
  const put = (patch: Partial<RuleDraft>) => setEdits({ ...draft, ...patch });
  const [runLimit, setRunLimit] = useState(RUNS_PAGE);
  const runs = useRpc("automations.runs", { id: automation?.id ?? "", limit: runLimit }, { enabled: Boolean(automation), placeholderData: keepPreviousData });
  const { project, ruledOut, ready } = useDraftStanding(draft);
  const writer = useWriterChoice();
  const writes = useAutomationWrites({ automation, draft, edits, setEdits, writer });
  const { busy } = writes;
  const problem = ruledOut ?? writes.error;
  const actions = (
    <PageActions
      automation={automation}
      edited={Boolean(edits)}
      busy={busy}
      ready={ready}
      onTurnOn={writes.turnOn}
      onSave={writes.saveEdits}
      onDiscard={() => setEdits(null)}
      onRemove={writes.removeIt}
    />
  );
  const listed = runs.data?.runs ?? [];
  return (
    <PageFrame name={draft.name.trim() || "New automation"} actions={actions}>
      <header className="automation-page-head">
        <input className="automation-page-name native-field" aria-label="Name" value={draft.name} maxLength={80} placeholder="Name it" onChange={(event) => put({ name: event.target.value })} />
        <div className="automation-page-state">
          <StateWords automation={automation} busy={busy} onSwitch={writes.switchTo} />
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{project?.name ?? "No project"}</span>
          {automation?.proposed && automation.madeBy ? (
            <>
              <span aria-hidden="true">·</span>
              <DraftedBy madeBy={automation.madeBy} />
            </>
          ) : null}
        </div>
      </header>
      {problem ? (
        <p className="automation-page-problem" role="alert">
          {problem}
        </p>
      ) : null}
      {automation ? <AutomationPulse automation={automation} history={runs.data?.history} /> : null}
      <section aria-labelledby="automation-when">
        <WhenHeading taskId={draft.taskId} />
        <WhenFields draft={draft} project={project} writer={writer} enabled={automation?.enabled ?? false} onChange={(trigger) => put({ trigger })} />
      </section>
      <section aria-labelledby="automation-do">
        <h2 id="automation-do" className="automation-heading">
          Do
        </h2>
        <StepsFields draft={draft} project={project} onChange={(actions) => put({ actions })} />
      </section>
      {automation && listed.length > 0 ? <AutomationRunList automation={automation} runs={listed} more={listed.length === runLimit} onMore={() => setRunLimit(runLimit + RUNS_PAGE)} /> : null}
    </PageFrame>
  );
}

/** An automation's page by its id, or a new one's. One that is gone says so. */
export function AutomationPage({ automationId, fresh }: { automationId: string | null; fresh?: Fresh }) {
  const all = useRpc("automations.list", {}, { enabled: Boolean(automationId) });
  const automation = automationId ? all.data?.find((each) => each.id === automationId) : null;
  if (automationId && !automation)
    return (
      <PageFrame name="Automation">
        <p className="automation-page-gone" role="status">
          {all.isLoading ? "Loading…" : (all.error?.message ?? "This automation is no longer here.")}
        </p>
      </PageFrame>
    );
  return <AutomationEditor automation={automation ?? null} fresh={fresh} />;
}
