import { placeWords, triggerWords } from "@openorc/client";
import { harnessShortName, isHarnessId, type Automation, type AutomationAction, type BoardColumn, type DescribedAutomation, type ModelOption } from "@openorc/protocol";
import { HarnessLogo } from "../components/HarnessLogo";
import { TriggerMark } from "../components/automations/TriggerMark";
import { Automation as AutomationMark, Trash2, X } from "../components/icons";
import { IconButton, Switch, Tooltip } from "../components/ui";
import { automationGlance, draftingGlance } from "../lib/automation-state";
import { useRpc, useRpcMutation } from "../lib/client";
import { cn } from "../lib/cn";
import { modelLabel } from "../lib/model-effort-label";
import { openThread, useRouter } from "../lib/router";
import { GlanceMark } from "./automation-runs";
import "./automations-page.css";

/** Who acts and how, in a few words: an agent by its model, a review as the reviewer app that posts it, a task by where it goes. */
function doerWords(action: AutomationAction, columns: readonly BoardColumn[], models: readonly ModelOption[] | undefined): string {
  if (action.kind === "agent") return action.choice ? modelLabel(action.choice, models) : "An agent";
  if (action.kind === "review") return "Review as your reviewer app";
  return action.kind === "move" ? `Move to ${placeWords(action, columns)}` : `New task in ${placeWords(action, columns)}`;
}

/** The steps as one line, in order. A model keeps its own name's case; the words of the steps after the first start small. */
function doersWords(automation: Automation, columns: readonly BoardColumn[], models: readonly ModelOption[] | undefined): string {
  return automation.actions
    .map((action, index) => {
      const words = doerWords(action, columns, models);
      return index === 0 || (action.kind === "agent" && action.choice) ? words : words.charAt(0).toLowerCase() + words.slice(1);
    })
    .join(", then ");
}

/**
 * An automation's row: what it waits for and who acts, where it stands, and its switch. It opens the automation's page.
 * A draft an agent wrote has no switch: it is turned on from its page, once read. Why it can't look, or why the app
 * switched it off, shows under it.
 */
export function AutomationRow({ automation, projectName }: { automation: Automation; projectName?: string | undefined }) {
  const flip = useRpcMutation("automations.switch");
  const remove = useRpcMutation("automations.remove");
  const columns = useRpc("board.columns", { projectId: automation.projectId }).data ?? [];
  const models = useRpc("agents.models", {}, { staleTime: 5 * 60_000 }).data;
  const lastThread = automation.lastRun?.threadId;
  const thread = useRpc("threads.get", { id: lastThread ?? "" }, { enabled: Boolean(lastThread) && automation.enabled }).data;
  const glance = automationGlance(automation, thread?.activity);
  const busy = flip.isPending || remove.isPending;
  const failed = flip.error?.message ?? remove.error?.message;
  return (
    <div data-automation={automation.id} className="schedule-row" data-tone={glance.tone === "off" ? "off" : undefined}>
      <div className="schedule-row-line">
        <button type="button" onClick={() => useRouter.getState().navigate({ view: "automation", automationId: automation.id })} className="schedule-row-open">
          <span className="schedule-row-well" aria-hidden="true">
            <TriggerMark trigger={automation.trigger} />
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="schedule-row-name truncate">{automation.name}</span>
            <span className="schedule-when truncate">
              {triggerWords(automation.trigger, Boolean(automation.taskId))}
              <span className="automation-row-arrow"> → </span>
              {doersWords(automation, columns, models)}
              {projectName ? ` · ${projectName}` : null}
            </span>
          </span>
        </button>
        <div className="schedule-tools">
          <Tooltip label="Delete automation">
            <IconButton className="schedule-delete" disabled={busy} aria-label="Delete automation" onClick={() => remove.mutate({ id: automation.id })}>
              <Trash2 size={15} />
            </IconButton>
          </Tooltip>
        </div>
        <span className="automation-row-state tabular" data-tone={glance.tone}>
          <GlanceMark glance={glance} />
          {glance.words}
        </span>
        {automation.proposed ? (
          <span className="automation-row-slot" />
        ) : (
          <Switch
            size="sm"
            aria-label={automation.enabled ? `Pause ${automation.name}` : `Resume ${automation.name}`}
            checked={automation.enabled}
            disabled={busy}
            onChange={() => flip.mutate({ id: automation.id, enabled: !automation.enabled })}
          />
        )}
      </div>
      {automation.problem ? (
        <p className={cn("schedule-row-note", automation.enabled && "text-attention", !automation.enabled && "text-bad")} role="status">
          {automation.problem}
        </p>
      ) : null}
      {failed ? (
        <p className="schedule-row-note text-bad" role="alert">
          {failed}
        </p>
      ) : null}
    </div>
  );
}

/** What the drafting thread is doing, in words under what the person wrote. */
function draftingWords(agent: string, tone: ReturnType<typeof draftingGlance>["tone"], waiting: boolean): string {
  if (tone === "live") return `${agent} is drafting it`;
  if (tone === "bad") return `${agent} stopped`;
  return waiting ? `${agent} is waiting for you` : `${agent} replied in its thread`;
}

/**
 * What a person described, while an agent drafts it in a thread of its own: their words and how the drafting goes. It
 * opens that thread. Once the agent writes it, its draft takes this row's place; Dismiss lets it go and leaves the thread.
 */
export function DescribedRow({ described, projectName }: { described: DescribedAutomation; projectName?: string | undefined }) {
  const forget = useRpcMutation("automations.forget");
  const thread = useRpc("threads.get", { id: described.threadId }).data;
  const glance = draftingGlance(thread);
  const agent = thread ? harnessShortName(thread.agent) : "An agent";
  return (
    <div data-described={described.threadId} className="schedule-row">
      <div className="schedule-row-line">
        <button type="button" onClick={() => openThread(described.threadId)} className="schedule-row-open">
          <span className="schedule-row-well" aria-hidden="true">
            {thread && isHarnessId(thread.agent) ? <HarnessLogo id={thread.agent} size={16} /> : <AutomationMark size={16} />}
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="schedule-row-name truncate">{described.words}</span>
            <span className="schedule-when truncate">
              {draftingWords(agent, glance.tone, thread?.activity === "waiting")}
              {projectName ? ` · ${projectName}` : null}
            </span>
          </span>
        </button>
        <div className="schedule-tools">
          <Tooltip label="Dismiss">
            <IconButton className="automation-row-dismiss" disabled={forget.isPending} aria-label="Dismiss" onClick={() => forget.mutate({ threadId: described.threadId })}>
              <X size={15} />
            </IconButton>
          </Tooltip>
        </div>
        <span className="automation-row-state tabular" data-tone={glance.tone}>
          <GlanceMark glance={glance} />
          {glance.words}
        </span>
        <span className="automation-row-slot" />
      </div>
      {forget.error ? (
        <p className="schedule-row-note text-bad" role="alert">
          {forget.error.message}
        </p>
      ) : null}
    </div>
  );
}
