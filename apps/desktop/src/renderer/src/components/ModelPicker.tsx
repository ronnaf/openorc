import { Popover } from "@base-ui/react/popover";
import { useHostedControlReason } from "./HostedConversationBoundary";
import { browserModels, catalogModel, modelChoiceFor, pickerCatalog, pickerSettings, providerChoice, providerGroups, type ModelChoice } from "@openorc/client";
import {
  effortLabel,
  harnessInfo,
  harnessInstalled,
  harnessLoggedIn,
  harnessName,
  isHarnessId,
  normalizeModelSettings,
  type AgentKind,
  type HarnessId,
  type ModelOption,
  type Orcling,
} from "@openorc/protocol";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useComposerControl } from "./composer-read-only";
import { CoversPreview } from "../lib/browser-preview";
import { useClaudeAccountId } from "../lib/claude-account";
import { PickerAccountRows, railedAccounts, useRailAccounts, warmAccountUsage, type PickerAccounts } from "./ModelPickerAccounts";
import { useRpc } from "../lib/client";
import { PickerFlyout } from "./PickerFlyout";
import { ComposerProviders } from "./ComposerProviders";
import { useRouter } from "../lib/router";
import { floatingGround } from "../lib/use-anchor-ground";
import { useModelCatalog } from "../lib/use-model-catalog";
import { useEnabledHarnesses } from "../lib/enabled-harnesses";
import { HarnessLogo } from "./HarnessLogo";
import { Brain, Check, ChevronDown, ChevronRight, Plus, RotateCcw, Search, Zap } from "./icons";
import { BrowserEffortFooter, ComposerEffortPanel, fastStatus } from "./ModelPickerEffort";
import { ModelPickerRail, type PickerSection } from "./ModelPickerRail";
import { OrclingRows, type OrclingPickerChoices } from "./ModelPickerRows";
import { OrclingAvatar } from "./OrclingAvatar";

export { defaultChoice, matchesQuery, multiProviderAgents, providerGroups } from "@openorc/client";
export type { ModelChoice } from "@openorc/client";
export type { OrclingPickerChoices } from "./ModelPickerRows";

/** The chosen model's name with the exact ID it pins, for tooltips. */
function modelTitle(current: ModelOption | undefined, model: string | undefined): string | undefined {
  return current ? `${current.label} · ${current.id}` : model;
}

function initialPickerSection(orclings: OrclingPickerChoices | undefined, value: ModelChoice | null, enabled: readonly HarnessId[]): PickerSection {
  if (orclings?.selectedId) return "orclings";
  if (value && isHarnessId(value.agent) && enabled.includes(value.agent)) return value.agent;
  return enabled[0] ?? "orclings";
}

function enabledPickerSection(section: PickerSection, fallback: PickerSection, enabled: readonly HarnessId[]): PickerSection {
  return section === "orclings" || enabled.includes(section) ? section : fallback;
}

/** The Orcling a picker shows as chosen, if any. */
function chosenOrcling(orclings: OrclingPickerChoices | undefined): Orcling | null {
  return orclings?.selectedId ? (orclings.options.find((orcling) => orcling.id === orclings.selectedId) ?? null) : null;
}

function modelRowMeta(model: ModelOption): ReactNode {
  if (model.unavailable) return <span className="model-picker-row-meta text-warn">{model.unavailable.split(/\.\s/)[0]}</span>;
  if (model.legacy) return <span className="model-picker-row-meta">legacy</span>;
  if (model.isDefault) return <span className="model-picker-row-meta">default</span>;
  return null;
}

/** The mark of the choice's agent; Claude's in the color of the account the choice runs on, where it has one. */
function pickerTriggerIcon(value: ModelChoice | null, modelSize: number, accounts?: PickerAccounts): ReactNode {
  if (!value || !isHarnessId(value.agent)) return null;
  const account = value.agent === "claude" ? railedAccounts(accounts) : undefined;
  return <HarnessLogo id={value.agent} size={modelSize} tint={account?.accounts.find((each) => each.id === account.current)?.color} />;
}

/** A saved choice for a disabled agent asks for a new choice without changing the saved draft or thread. */
function useEnabledChoice(value: ModelChoice | null, harnesses?: readonly HarnessId[]): ModelChoice | null {
  const enabled = useEnabledHarnesses(harnesses);
  return value && isHarnessId(value.agent) && enabled.includes(value.agent) ? normalizeModelSettings(value) : null;
}

/** Keep the floating panel inside the conversation pane, including after a pane resize. */
function usePickerPopup() {
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<"top" | "bottom">("top");
  const [boundary, setBoundary] = useState<Element>();
  const [maxWidth, setMaxWidth] = useState<number>();
  const trigger = useRef<HTMLButtonElement>(null);
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    const element = trigger.current?.closest(".thread-pane") ?? trigger.current?.closest(".well") ?? undefined;
    setBoundary(element);
    const bounds = element?.getBoundingClientRect();
    const anchor = trigger.current?.getBoundingClientRect();
    // Leave room for a longer list when browsing another provider.
    if (anchor && bounds) setSide(anchor.top - bounds.top >= bounds.bottom - anchor.bottom ? "top" : "bottom");
    const width = bounds?.width;
    setMaxWidth(width && width > 0 ? Math.max(0, width - 24) : undefined);
  };
  useLayoutEffect(() => {
    if (!open || !boundary || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const width = boundary.getBoundingClientRect().width;
      setMaxWidth(width > 0 ? Math.max(0, width - 24) : undefined);
    });
    observer.observe(boundary);
    return () => observer.disconnect();
  }, [open, boundary]);
  return { open, setOpen, trigger, boundary, maxWidth, side, onOpenChange };
}

const SECTION_LABELS: Record<"orclings", string> = { orclings: "Orclings" };
const sectionLabel = (section: PickerSection) => (isHarnessId(section) ? `${harnessName(section)} models` : SECTION_LABELS[section]);

/** Arrow keys move between the picker's enabled rows; up from the first goes back to the search field. */
function moveRowFocusIn(event: KeyboardEvent<HTMLButtonElement>, results: HTMLElement | null, search: HTMLInputElement | null): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const rows = [...(results?.querySelectorAll<HTMLButtonElement>(":is([data-picker-row], [data-more-models]):not(:disabled)") ?? [])];
  const index = rows.indexOf(event.currentTarget);
  if (event.key === "ArrowDown") rows[index + 1]?.focus();
  else if (index > 0) rows[index - 1]?.focus();
  else search?.focus();
}

/**
 * A provider's tab selects one of its models, so the choice follows the list on show, and the chosen row scrolls into
 * view below the accounts. Each agent's choice is kept while the picker stays open, so going back finds it again. A
 * provider that can't run, or a chosen Orcling, leaves the choice alone.
 */
function useProviderTabChoice({
  list,
  value,
  runs,
  locked,
  select,
  results,
}: {
  list: ModelOption[];
  value: ModelChoice | null;
  runs: (agent: HarnessId) => boolean;
  locked: boolean;
  select: (choice: ModelChoice) => void;
  results: RefObject<HTMLDivElement | null>;
}) {
  const earlier = useRef(new Map<AgentKind, ModelChoice>());
  const reveal = useRef(false);
  useLayoutEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    results.current?.querySelector("[data-model-row][aria-pressed='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [value?.agent, value?.model, results]);
  return (next: PickerSection) => {
    if (!isHarnessId(next) || next === value?.agent || locked || !runs(next)) return;
    if (value) earlier.current.set(value.agent, value);
    const choice = providerChoice(list, next, earlier.current.get(next), value);
    if (!choice) return;
    reveal.current = true;
    select(choice);
  };
}

/**
 * A choice of no model of its own, for a picker whose choice may be left to something else, such as an agent that runs
 * on its task's model: what the trigger reads while it is chosen, its mark, and how it is chosen.
 */
export type PickerUnset = { label: string; icon: ReactNode; choose: () => void };

/** The first row of each agent's models where a picker offers no model of its own. Choosing it closes the picker, since no model leaves no effort to set. */
function UnsetRow({
  unset,
  chosen,
  disabled,
  close,
  moveRowFocus,
}: {
  unset: PickerUnset;
  chosen: boolean;
  disabled?: boolean | undefined;
  close: () => void;
  moveRowFocus: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-picker-row
      className="model-picker-row"
      aria-pressed={chosen}
      disabled={disabled}
      onClick={() => {
        unset.choose();
        close();
      }}
      onKeyDown={moveRowFocus}
    >
      <span className="model-picker-row-name">{unset.label}</span>
      {chosen ? <Check size={15} className="model-picker-check" aria-hidden="true" /> : null}
    </button>
  );
}

/** Search and effort stay fixed while the provider's model list scrolls. */
function ModelBrowser({
  value,
  onChange,
  onSelectModel = onChange,
  orclings,
  accounts,
  showEffort,
  showFast,
  disabled,
  compact = false,
  boundary,
  close,
  harnesses,
  cloud,
  unset,
}: {
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  onSelectModel?: (choice: ModelChoice) => void;
  orclings?: OrclingPickerChoices;
  /** The accounts to offer above their agent's models, with what each has left. */
  accounts?: PickerAccounts | undefined;
  showEffort: boolean;
  showFast: boolean;
  disabled?: boolean;
  compact?: boolean;
  boundary?: Element;
  close: () => void;
  harnesses?: readonly HarnessId[];
  /** The models OpenOrc Cloud runs, in place of this Mac's. */
  cloud?: boolean | undefined;
  unset?: PickerUnset | undefined;
}) {
  const [previewAccountId, setPreviewAccountId] = useState<string>();
  const hostingReason = useHostedControlReason("claudeAccount");
  const offered = (cloud || hostingReason) && !accounts?.cloud ? undefined : accounts;
  const preview = offered?.accounts.find((account) => account.id === previewAccountId);
  const changingAccount = previewAccountId !== undefined && previewAccountId !== offered?.current;
  const previewBlocked = changingAccount && (!preview || preview.status !== "ready" || Boolean(offered?.blocked && !offered.canPreviewWhileBlocked));
  const switchReason = changingAccount ? offered?.blocked : undefined;
  const previewClaudeId = !offered?.cloud && !previewBlocked ? preview?.id : undefined;
  const models = useModelCatalog(cloud, previewClaudeId);
  const enabled = useEnabledHarnesses(harnesses);
  const scoped = useClaudeAccountId();
  const claudeAccountId = previewClaudeId ?? scoped;
  const system = useRpc("system.info", claudeAccountId ? { claudeAccountId } : {});
  const list = useMemo(() => pickerCatalog((models.data ?? []).filter((model) => isHarnessId(model.agent) && enabled.includes(model.agent))), [models.data, enabled]);
  const current = catalogModel(list, value);
  const [chosenSection, setSection] = useState<PickerSection>(() => initialPickerSection(orclings, value, enabled));
  const section = enabledPickerSection(chosenSection, initialPickerSection(orclings, value, enabled), enabled);
  const [query, setQuery] = useState("");
  const [showMore, setShowMore] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  // An Orcling brings its own effort and Fast mode.
  const orclingSettings = Boolean(orclings?.selectedId);
  const harness = isHarnessId(section) ? section : null;
  const provider = harness && system.data ? harnessInfo(system.data, harness) : null;
  // OpenOrc Cloud runs its agents with the person's sign-ins there; this Mac runs those it is signed in to.
  const runs = (agent: HarnessId) => Boolean(cloud) || Boolean(system.data && harnessLoggedIn(harnessInfo(system.data, agent)));
  const ready = !harness || runs(harness);
  const { more, searching, visible, multiProvider } = browserModels({ list, section: harness, query, compact, selected: changingAccount || orclingSettings ? undefined : current });
  const {
    efforts: effortOptions,
    defaultEffort,
    effort,
    effortIndex,
    fast,
    fastAvailable,
    fastBlocked,
    fastHint,
  } = pickerSettings({ model: current, value, loading: models.isPending, failed: models.isError });
  const selectProvider = useProviderTabChoice({ list, value, runs, locked: orclingSettings || Boolean(disabled), select: onSelectModel, results });

  const switchSection = (next: PickerSection, accountId?: string) => {
    setPreviewAccountId(accountId);
    setSection(next);
    setQuery("");
    setShowMore(false);
    if (results.current) results.current.scrollTop = 0;
    if (!compact) selectProvider(next);
  };
  const chooseModel = (model: ModelOption) => {
    onSelectModel(modelChoiceFor(model, value));
    if (changingAccount && preview && offered && model.agent === (offered.section ?? "claude")) offered.choose(preview.id);
    close();
  };
  const moveRowFocus = (event: KeyboardEvent<HTMLButtonElement>) => moveRowFocusIn(event, results.current, search.current);
  const modelRow = (model: ModelOption, showProvider: boolean, inFlyout = false) => {
    const selected = !changingAccount && !orclings?.selectedId && value?.agent === model.agent && value.model === model.id;
    return (
      <button
        key={`${model.agent}:${model.id}`}
        type="button"
        data-picker-row
        data-model-row
        className="model-picker-row"
        aria-pressed={selected}
        data-tip={switchReason ?? model.unavailable ?? model.id}
        aria-description={switchReason}
        disabled={disabled || previewBlocked || Boolean(switchReason) || !ready || Boolean(model.unavailable)}
        onClick={() => chooseModel(model)}
        onKeyDown={inFlyout ? undefined : moveRowFocus}
      >
        <span className="model-picker-row-name">{model.label}</span>
        {showProvider && model.provider && multiProvider.has(model.agent) ? <span className="model-picker-row-meta">{model.provider.label}</span> : null}
        {modelRowMeta(model)}
        {selected ? <Check size={15} className="model-picker-check" aria-hidden="true" /> : null}
      </button>
    );
  };

  const railAccounts = useRailAccounts(compact ? undefined : accounts, disabled);
  // Fast shows only where it can run, or while a saved request is on so it can be turned off.
  const fastShown = showFast && !orclingSettings && (fastAvailable || fast);
  return (
    <div className="model-picker-layout">
      <Popover.Title className="sr-only">{showEffort ? "Model and effort" : "Choose a model"}</Popover.Title>
      {!compact ? (
        <ModelPickerRail
          section={section}
          onSectionChange={switchSection}
          enabled={enabled}
          orclings={Boolean(orclings)}
          system={system.data}
          accounts={railAccounts}
          fast={
            fastShown
              ? {
                  active: fast,
                  blocked: fastBlocked,
                  hint: fastHint,
                  disabled: Boolean(disabled || !value),
                  onToggle: () => {
                    if (value) onChange({ ...value, fastMode: !fast });
                  },
                }
              : null
          }
        />
      ) : null}
      <div className="model-picker-main">
        {compact ? (
          <ComposerProviders
            section={section}
            enabled={enabled}
            accounts={offered}
            orclings={Boolean(orclings)}
            system={system.data}
            cloud={Boolean(cloud)}
            claudeAccountId={claudeAccountId}
            disabled={Boolean(disabled)}
            boundary={boundary}
            previewAccountId={preview?.id}
            onChoose={switchSection}
          />
        ) : null}
        {!compact || harness ? (
          <div className="model-picker-search">
            <Search size={16} aria-hidden="true" />
            <input
              ref={search}
              value={query}
              aria-label="Search models"
              placeholder="Search models"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  results.current?.querySelector<HTMLButtonElement>(":is([data-picker-row], [data-more-models]):not(:disabled)")?.focus();
                }
              }}
            />
            <button type="button" aria-label="Refresh models" data-tip="Refresh models" disabled={models.isFetching} onClick={() => void models.refreshModels()}>
              <RotateCcw size={15} />
            </button>
          </div>
        ) : null}
        <div ref={results} className="model-picker-results" aria-label={sectionLabel(section)}>
          {models.providers
            .filter((item) => item.message && (compact ? item.agent === section : enabled.includes(item.agent)))
            .map((item) => (
              <p key={item.agent} role="status" className="model-picker-message">
                {harnessName(item.agent)}: {item.message}
              </p>
            ))}
          {value && !current && models.data ? <p className="model-picker-message">Saved model: {value.model}. It is not in the current catalog; your selection is unchanged.</p> : null}
          {models.isFetching && (!compact || !models.data) ? (
            <p role="status" className="model-picker-message">
              {models.data ? "Refreshing models…" : "Loading models…"}
            </p>
          ) : null}
          {models.isError && !models.isFetching ? (
            <div role="alert" className="model-picker-message">
              {models.data ? "Could not refresh models. Showing the last loaded list." : "Could not load models."}
              <button type="button" className="model-picker-text-action" onClick={() => void models.refreshModels()}>
                Retry loading models
              </button>
            </div>
          ) : null}

          {section === "orclings" ? <OrclingRows orclings={orclings} models={list} disabled={disabled} close={close} moveRowFocus={moveRowFocus} /> : null}
          {harness ? (
            <>
              {!ready && system.data ? (
                <p className="model-picker-message">
                  {provider && harnessInstalled(provider) ? `Sign in to ${harnessName(harness)} to use its models.` : `Install ${harnessName(harness)} to use its models.`}
                </p>
              ) : null}
              {unset && !searching ? <UnsetRow unset={unset} chosen={!value} disabled={disabled} close={close} moveRowFocus={moveRowFocus} /> : null}
              {compact && offered?.error ? (
                <p role="alert" className="model-picker-message text-bad">
                  {offered.error}
                </p>
              ) : null}
              {!compact || (!offered && hostingReason) ? <PickerAccountRows section={harness} searching={searching} accounts={accounts} disabled={disabled} moveRowFocus={moveRowFocus} /> : null}
              {searching
                ? visible.map((model) => modelRow(model, true))
                : providerGroups(visible, harness).map(([label, group]) => (
                    <div key={label ?? "default"} className="model-picker-group">
                      {label ? <div className="model-picker-group-label">{label}</div> : null}
                      {group.map((model) => modelRow(model, false))}
                    </div>
                  ))}
              {compact && more.length > 0 ? (
                <Popover.Root open={showMore} onOpenChange={setShowMore}>
                  <Popover.Trigger
                    data-more-models
                    className="model-picker-text-action justify-between"
                    onKeyDown={(event) => {
                      if (event.key === "ArrowRight") {
                        event.preventDefault();
                        setShowMore(true);
                      } else moveRowFocus(event);
                    }}
                  >
                    More models · {more.length} <ChevronRight size={14} />
                  </Popover.Trigger>
                  <PickerFlyout boundary={boundary} align="end" title="More models" groupLabel="Older models" onClose={() => setShowMore(false)}>
                    {more.map((model) => modelRow(model, true, true))}
                  </PickerFlyout>
                </Popover.Root>
              ) : null}
              {!compact && more.length > 0 ? (
                <>
                  <button type="button" className="model-picker-text-action" aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
                    Legacy models · {more.length} <ChevronDown size={13} className={showMore ? "rotate-180" : undefined} />
                  </button>
                  {showMore ? more.map((model) => modelRow(model, true)) : null}
                </>
              ) : null}
              {visible.length === 0 && more.length === 0 && !models.isFetching && !models.isError ? (
                <p className="model-picker-message">{searching ? "No models match." : `${harnessName(harness)} listed no models.`}</p>
              ) : null}
              {cloud || compact ? null : (
                <button type="button" className="model-picker-text-action model-picker-manage" onClick={() => useRouter.getState().navigate({ view: "settings" })}>
                  <Plus size={14} /> Add providers
                </button>
              )}
            </>
          ) : null}
        </div>
        {showEffort && !orclingSettings ? (
          <BrowserEffortFooter
            value={value}
            current={current}
            onChange={onChange}
            disabled={disabled}
            efforts={effortOptions}
            index={effortIndex}
            effort={effort}
            defaultEffort={defaultEffort}
            fast={fast}
            fastBlocked={fastBlocked}
            fastHint={fastHint}
            failed={models.isError}
          />
        ) : null}
      </div>
    </div>
  );
}

/** What the compact trigger shows after its label: the model a chosen Orcling runs on, or the chosen model's effort. */
function triggerDetail(orcling: Orcling | null, effort: string | null | undefined, models: ModelOption[] | undefined): string | null {
  if (orcling) return catalogModel(models, orcling.settings)?.label ?? orcling.settings.model;
  return effort ? effortLabel(effort) : null;
}

/** The trigger's mark: a chosen Orcling's face, else the model's agent, else the mark of no model of its own where one is offered. */
function triggerIcon(orcling: Orcling | null, value: ModelChoice | null, unset: PickerUnset | undefined): ReactNode {
  if (orcling) return <OrclingAvatar orcling={orcling} size={14} />;
  return pickerTriggerIcon(value, 14) ?? unset?.icon ?? null;
}

/** The picker trigger stays compact; the panel contains the complete selection flow. */
export function ModelPicker({
  value,
  onChange,
  disabled,
  showEffort = true,
  orclings,
  accounts,
  placeholder = "Choose a model",
  ariaLabel,
  limits,
  unset,
}: {
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  disabled?: boolean;
  showEffort?: boolean;
  orclings?: OrclingPickerChoices;
  /** The Claude accounts to offer above Claude's models, with what each has left. */
  accounts?: PickerAccounts | undefined;
  placeholder?: string;
  ariaLabel?: string;
  limits?: ModelLimits | undefined;
  /** Offers no model of its own, as the first choice, and the trigger reads it while it is chosen. */
  unset?: PickerUnset | undefined;
}) {
  const models = useModelCatalog(limits?.cloud);
  const popup = usePickerPopup();
  const empty = unset?.label ?? placeholder;
  value = useEnabledChoice(value, limits?.harnesses);
  const current = catalogModel(models.data, value);
  const chosen = chosenOrcling(orclings);
  const selectedLabel = chosen?.name;
  const detail = triggerDetail(chosen, showEffort && !selectedLabel ? value?.effort : null, models.data);
  return (
    <Popover.Root
      open={popup.open}
      onOpenChange={(next) => {
        popup.onOpenChange(next);
        if (next) void models.refetch();
      }}
    >
      <Popover.Trigger
        ref={popup.trigger}
        disabled={disabled}
        aria-label={ariaLabel}
        {...warmAccountUsage(accounts)}
        data-tip={selectedLabel ?? modelTitle(current, value?.model) ?? empty}
        className="inline-flex min-w-0 items-center gap-1.5 h-7 pl-2 pr-1.5 rounded-md text-base text-ink-2 hover:bg-surface-2 hover:text-ink disabled:text-ink-4 disabled:pointer-events-none"
      >
        {triggerIcon(chosen, value, unset)}
        <span className="truncate max-w-40">{selectedLabel ?? current?.label ?? value?.model ?? empty}</span>
        {detail ? <span className="model-effort shrink-0 text-ink-3 text-sm">{detail}</span> : null}
        <ChevronDown size={13} className="text-ink-4" />
      </Popover.Trigger>
      <Popover.Portal>
        <CoversPreview />
        <Popover.Positioner side="top" align="start" sideOffset={6} collisionPadding={12} collisionBoundary={popup.boundary}>
          <Popover.Popup className="model-picker-popup" initialFocus={false} data-no-effort={!showEffort || undefined} style={popup.maxWidth ? { maxWidth: popup.maxWidth } : undefined}>
            <ModelBrowser
              value={value}
              onChange={onChange}
              orclings={orclings}
              accounts={accounts}
              showEffort={showEffort}
              showFast={showEffort && (limits?.fast ?? true)}
              disabled={disabled}
              harnesses={limits?.harnesses}
              cloud={limits?.cloud}
              unset={unset}
              close={() => popup.setOpen(false)}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ComposerTriggerIcon({ orcling, value, unset, accounts }: { orcling: Orcling | null; value: ModelChoice | null; unset: PickerUnset | undefined; accounts: PickerAccounts | undefined }) {
  if (orcling) return <OrclingAvatar orcling={orcling} size={14} />;
  return <>{pickerTriggerIcon(value, 14, accounts) ?? unset?.icon}</>;
}

function composerModelName(orclings: OrclingPickerChoices | undefined, current: ModelOption | undefined, value: ModelChoice | null, unset: PickerUnset | undefined): string {
  return chosenOrcling(orclings)?.name ?? current?.label ?? value?.model ?? unset?.label ?? "Choose model";
}

/** Whether the browser offers Fast mode: beside the effort, where Fast can run here, or where the hosted conversation says why it can't. */
const fastOffered = (showEffort: boolean, hostedReason: string | null, limits: ModelLimits | undefined): boolean => showEffort && (Boolean(hostedReason) || (limits?.fast ?? true));

interface ComposerModelPickerProps {
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  onSelectModel?: (choice: ModelChoice) => void;
  orclings?: OrclingPickerChoices;
  /** The accounts the conversation can run on; the picker shows them with their usage and switches between them. */
  accounts?: PickerAccounts | undefined;
  disabled?: boolean;
  settingsDisabled?: boolean;
  limits?: ModelLimits | undefined;
  /** Offers no model of its own, as the first choice, and the trigger reads it while it is chosen. */
  unset?: PickerUnset | undefined;
  /** Whether it offers the model's effort; off where the model's answer does not use one. */
  showEffort?: boolean;
}

/** Where the turn runs takes only these agents, and Fast only when `fast`; on OpenOrc Cloud, its models (`cloud`). */
export type ModelLimits = { harnesses: readonly HarnessId[]; fast: boolean; cloud?: boolean };

export function ComposerModelPicker({ value, onChange, onSelectModel, orclings, accounts, disabled, settingsDisabled = false, limits, unset, showEffort = true }: ComposerModelPickerProps) {
  const fastReason = useHostedControlReason("speed");
  const models = useModelCatalog(limits?.cloud);
  const popup = usePickerPopup();
  value = useEnabledChoice(value, limits?.harnesses);
  const current = catalogModel(models.data, value);
  const {
    efforts,
    defaultEffort,
    effort,
    effortIndex: index,
    fast,
    fastAvailable,
    fastBlocked,
    fastHint,
  } = pickerSettings({ model: current, value, loading: models.isPending, failed: models.isError });
  const label = effort ? effortLabel(effort) : "Default";
  const effortPopup = usePickerPopup();
  const showSpeed = fastOffered(showEffort, fastReason, limits) && (fastAvailable || fast || Boolean(fastReason));
  const selectable = efforts.length > 1;
  const control = useComposerControl(disabled, modelTitle(current, value?.model) ?? "Choose a model");
  const speedHint = fast && fastBlocked ? fastStatus(fast, fastBlocked) + fastHint : null;
  return (
    <>
      <span className="composer-model">
        <Popover.Root
          open={popup.open && !control.disabled}
          onOpenChange={(next) => {
            popup.onOpenChange(next);
            if (next) void models.refetch();
          }}
        >
          <Popover.Trigger ref={popup.trigger} disabled={control.disabled} className="composer-model-trigger" aria-label="Choose model" {...warmAccountUsage(accounts)} data-tip={control.reason}>
            <ComposerTriggerIcon orcling={chosenOrcling(orclings)} value={value} unset={unset} accounts={accounts} />
            <span className="composer-model-name">{composerModelName(orclings, current, value, unset)}</span>
          </Popover.Trigger>
          <Popover.Portal>
            <CoversPreview />
            <Popover.Positioner
              collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
              side={popup.side}
              align="start"
              sideOffset={6}
              collisionPadding={12}
              collisionBoundary={popup.boundary}
            >
              <Popover.Popup ref={floatingGround} className="model-picker-popup picker-compact composer-float" initialFocus={false} style={{ maxWidth: popup.maxWidth }}>
                <ModelBrowser
                  compact
                  boundary={popup.boundary}
                  value={value}
                  onChange={onChange}
                  onSelectModel={onSelectModel}
                  orclings={orclings}
                  accounts={accounts}
                  showEffort={false}
                  showFast={false}
                  harnesses={limits?.harnesses}
                  cloud={limits?.cloud}
                  unset={unset}
                  disabled={settingsDisabled}
                  close={() => popup.setOpen(false)}
                />
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </span>
      {value && showEffort && !orclings?.selectedId && (selectable || showSpeed) ? (
        <Popover.Root open={effortPopup.open && !control.disabled} onOpenChange={effortPopup.onOpenChange}>
          <Popover.Trigger
            ref={effortPopup.trigger}
            className="composer-chip picker-effort-trigger"
            aria-label="Reasoning effort"
            disabled={control.disabled || settingsDisabled}
            data-tip={control.disabled ? control.reason : (speedHint ?? label)}
          >
            {fast ? (
              <Zap size={13} aria-label={fastBlocked ? "Fast mode can't run" : "Fast mode requested"} className="composer-fast-indicator" data-blocked={fastBlocked || undefined} />
            ) : (
              <Brain size={13} className="picker-effort-mark" />
            )}
            <span className="composer-model-effort">{selectable ? label : "Fast mode"}</span>
          </Popover.Trigger>
          <Popover.Portal>
            <CoversPreview />
            <Popover.Positioner
              collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={12}
              collisionBoundary={effortPopup.boundary}
            >
              <Popover.Popup ref={floatingGround} className="composer-effort-popup picker-compact composer-float" style={{ maxWidth: effortPopup.maxWidth }}>
                <ComposerEffortPanel
                  value={value}
                  onChange={onChange}
                  efforts={efforts}
                  index={index}
                  defaultEffort={defaultEffort}
                  fast={fast}
                  showSpeed={showSpeed}
                  fastReason={fastReason}
                  fastBlocked={fastBlocked}
                  fastHint={fastHint}
                  close={() => effortPopup.setOpen(false)}
                />
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      ) : null}
    </>
  );
}
