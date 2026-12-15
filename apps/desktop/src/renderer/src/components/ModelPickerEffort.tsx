import { Popover } from "@base-ui/react/popover";
import type { ModelChoice } from "@openorc/client";
import { ULTRACODE_EFFORT, effortHint, effortLabel, type AgentKind, type ModelOption } from "@openorc/protocol";
import { useId, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { EffortGalaxy } from "./EffortGalaxy";
import { FastModeRocket } from "./FastModeRocket";
import { Check, RotateCcw, Zap } from "./icons";
import { HostedControlReason } from "./HostedControlReason";
import { Select, Switch } from "./ui";

/** How the Fast description opens: silent when Fast is off, and a request the catalog says cannot run is not called requested. */
export function fastStatus(fast: boolean, blocked: boolean): string {
  if (!fast) return "";
  return blocked ? "Fast can't run. " : "Fast requested. ";
}

/** What a picker knows about the chosen model's effort and Fast settings. */
interface EffortSettings {
  value: ModelChoice | null;
  current: ModelOption | undefined;
  onChange: (choice: ModelChoice) => void;
  disabled?: boolean | undefined;
  efforts: string[];
  index: number;
  defaultEffort: string | null;
  fast: boolean;
  fastBlocked: boolean;
  fastHint: string;
  failed: boolean;
}

/** The model browser's effort footer, below the model list. */
export function BrowserEffortFooter({ value, current, onChange, disabled, efforts, index, effort, defaultEffort, fast, fastBlocked, fastHint, failed }: EffortSettings & { effort: string | null }) {
  const choosing = efforts.length > 1 && value !== null;
  const note = choosing ? null : effortNote(current, failed);
  // No effort row when there is nothing to choose and nothing wrong to say.
  if (!choosing && !note && !(fast && fastBlocked)) return null;
  return <EffortFooter {...{ value, current, onChange, disabled, efforts, index, effort, defaultEffort, fast, fastBlocked, fastHint, failed }} choosing={choosing} note={note} />;
}

function EffortFooter({
  value,
  current,
  onChange,
  disabled,
  efforts,
  index,
  effort,
  defaultEffort,
  fast,
  fastBlocked,
  fastHint,
  choosing,
  note,
}: EffortSettings & { effort: string | null; choosing: boolean; note: string | null }) {
  return (
    <div className="model-picker-footer">
      <div className="model-picker-effort-heading">
        <span>Reasoning effort</span>
        <span className="model-picker-effort-value">{effort ? effortLabel(effort) : "Default"}</span>
        <button
          type="button"
          className="model-picker-reset"
          aria-label="Reset effort to model default"
          data-tip="Reset to model default"
          disabled={disabled || !value || !current || value.effort === defaultEffort}
          onClick={() => {
            if (value && current) onChange({ ...value, effort: defaultEffort });
          }}
        >
          <RotateCcw size={14} />
        </button>
      </div>
      {choosing && value ? (
        <EffortControl
          key={`${value.agent}:${value.model}`}
          agent={value.agent}
          efforts={efforts}
          fast={fast && !fastBlocked}
          disabled={disabled}
          value={index}
          onChange={(next) => {
            const selected = efforts[next];
            if (selected && selected !== value.effort) onChange({ ...value, effort: selected });
          }}
        />
      ) : null}
      {note ? <p className="model-picker-effort-empty">{note}</p> : null}
      {effortHint(effort) ? <p className="model-picker-effort-hint">{effortHint(effort)}</p> : null}
      {fast && fastBlocked ? (
        <p className="model-picker-effort-hint">
          {fastStatus(fast, fastBlocked)}
          {fastHint}
        </p>
      ) : null}
    </div>
  );
}

export function ComposerEffortPanel({
  value,
  onChange,
  efforts,
  index,
  defaultEffort,
  fast,
  showSpeed,
  fastReason,
  fastBlocked,
  fastHint,
  close,
}: Pick<EffortSettings, "onChange" | "efforts" | "index" | "defaultEffort" | "fast" | "fastBlocked" | "fastHint"> & {
  value: ModelChoice;
  showSpeed: boolean;
  fastReason: string | null;
  close: () => void;
}) {
  const description = useId();
  const choosing = efforts.length > 1;
  const change = (effort: string | null) => {
    if (effort !== value.effort) onChange({ ...value, effort });
    close();
  };
  return (
    <>
      {choosing ? (
        <div className="picker-effort-head">
          <Popover.Title>Reasoning effort</Popover.Title>
          <button
            type="button"
            className="model-picker-reset"
            aria-label="Reset effort to model default"
            data-tip="Reset to model default"
            disabled={value.effort === defaultEffort}
            onClick={() => change(defaultEffort)}
          >
            <RotateCcw size={14} />
          </button>
        </div>
      ) : (
        <Popover.Title className="sr-only">Fast mode</Popover.Title>
      )}
      {choosing ? (
        <div
          className="picker-effort-levels"
          role="group"
          aria-label="Effort levels"
          onKeyDown={(event) => {
            if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const rows = event.currentTarget.querySelectorAll("button");
            const i = Array.from(rows).findIndex((row) => row === event.target);
            let next = i + (event.key === "ArrowDown" ? 1 : -1);
            if (event.key === "Home") next = 0;
            if (event.key === "End") next = rows.length - 1;
            rows[(next + rows.length) % rows.length]?.focus();
          }}
        >
          {efforts.map((effort, i) => (
            <button key={effort} type="button" className="model-picker-row" aria-pressed={i === index} data-tip={effortHint(effort) ?? undefined} onClick={() => change(effort)}>
              <span className="model-picker-row-name">{effortLabel(effort)}</span>
              {effort === defaultEffort && effort !== "default" ? <span className="model-picker-row-meta">default</span> : null}
              {i === index ? <Check size={15} className="model-picker-check" aria-hidden="true" /> : null}
            </button>
          ))}
        </div>
      ) : null}
      {showSpeed ? (
        <div className="picker-speed">
          <HostedControlReason label="Fast mode" reason={fastReason}>
            <label className="model-picker-row" data-tip={fastReason ?? fastHint} data-blocked={(fast && fastBlocked) || undefined}>
              <Zap size={15} />
              <span className="model-picker-row-name">Fast mode</span>
              <Switch size="sm" aria-label="Fast mode" checked={fast} disabled={Boolean(fastReason)} aria-describedby={description} onChange={() => onChange({ ...value, fastMode: !fast })} />
            </label>
          </HostedControlReason>
          <span id={description} className={fast && fastBlocked ? "model-picker-effort-hint" : "sr-only"}>
            {fastStatus(fast, fastBlocked)}
            {fastHint}
          </span>
        </div>
      ) : null}
    </>
  );
}

/**
 * Why the chosen model's effort can't be set, when something is wrong: the model can't run, or the models didn't load.
 * None for a model that simply offers nothing to choose, which shows no effort row.
 */
export function effortNote(model: ModelOption | undefined, failed: boolean): string | null {
  if (model?.unavailable) return model.unavailable;
  return failed ? "Could not load effort options. Try Refresh models." : null;
}

type EffortControlProps = { efforts: string[]; value: number; fast: boolean; onChange: (index: number) => void; disabled?: boolean };

export function EffortControl({ agent, ...props }: EffortControlProps & { agent: AgentKind }) {
  // Named variants and an unresolved default have no honest position on a
  // low-to-high scale. Preserve the advertised choices without ranking them.
  const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", ULTRACODE_EFFORT];
  const ordered = props.efforts.every((effort, index) => levels.includes(effort) && (index === 0 || levels.indexOf(effort) > levels.indexOf(props.efforts[index - 1]!)));
  if (agent === "opencode" || props.value < 0 || !ordered) {
    return (
      <Select className="w-full mt-3" aria-label="Reasoning effort" value={props.value} disabled={props.disabled} onChange={(event) => props.onChange(Number(event.target.value))}>
        {props.value < 0 ? (
          <option value={-1} disabled>
            Choose an effort
          </option>
        ) : null}
        {props.efforts.map((effort, index) => (
          <option key={effort} value={index}>
            {effortLabel(effort)}
          </option>
        ))}
      </Select>
    );
  }
  return <EffortSlider {...props} />;
}

function EffortSlider({ efforts, value, fast, onChange, disabled }: EffortControlProps) {
  const [position, setPosition] = useState<number | null>(null);
  const drag = useRef<{ id: number; initial: number; offset: number } | null>(null);
  const flight = useRef<HTMLDivElement>(null);
  const max = efforts.length - 1;
  const fraction = (position ?? value) / max;
  // Measure travel against the slider's inline size, keeping the whole thumb or rocket inside its ends.
  const thumbInset = fast ? 32 : 14;
  const style = { "--effort-center": `calc(${fraction * 100}cqw + ${thumbInset * (1 - 2 * fraction)}px)` } as CSSProperties;
  const finishLaunch = () =>
    flight.current
      ?.querySelector(".fast-mode-rocket")
      ?.getAnimations()
      .forEach((animation) => animation.finish());
  const move = (event: PointerEvent<HTMLInputElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const next = Math.max(0, Math.min(max, ((event.clientX - rect.left - thumbInset - (drag.current?.offset ?? 0)) / Math.max(1, rect.width - 2 * thumbInset)) * max));
    setPosition(next);
    onChange(Math.round(next));
  };
  const finish = (event: PointerEvent<HTMLInputElement>, cancel = false) => {
    if (drag.current?.id !== event.pointerId) return;
    if (cancel) onChange(drag.current.initial);
    else move(event);
    drag.current = null;
    setPosition(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return (
    <div
      className="composer-effort-slider"
      data-fast={fast || undefined}
      data-max={value === max || undefined}
      data-ultracode={efforts[value] === ULTRACODE_EFFORT || undefined}
      data-dragging={position !== null || undefined}
      style={style}
    >
      <div className="composer-effort-fill" aria-hidden="true">
        {value === max ? <EffortGalaxy /> : null}
      </div>
      <div className="composer-effort-ticks" aria-hidden="true">
        {efforts.map((e) => (
          // Ultracode is a mode on top of the levels, so its stop sits apart from them.
          <i key={e} data-detached={e === ULTRACODE_EFFORT || undefined} />
        ))}
      </div>
      {fast ? (
        <div ref={flight} className="fast-mode-flight" aria-hidden="true">
          <FastModeRocket />
        </div>
      ) : (
        <div className="composer-effort-thumb" aria-hidden="true" />
      )}
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        aria-label="Reasoning effort"
        aria-valuetext={effortLabel(efforts[value] ?? "default")}
        onChange={(event) => {
          finishLaunch();
          onChange(Number(event.target.value));
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus();
          // Grabbing the control takes over immediately, even during the launch.
          finishLaunch();
          const rect = event.currentTarget.getBoundingClientRect();
          const distance = event.clientX - (rect.left + thumbInset + (value / max) * (rect.width - 2 * thumbInset));
          drag.current = { id: event.pointerId, initial: value, offset: Math.abs(distance) <= thumbInset ? distance : 0 };
          event.currentTarget.setPointerCapture(event.pointerId);
          move(event);
        }}
        onPointerMove={(event) => {
          if (drag.current?.id === event.pointerId) move(event);
        }}
        onPointerUp={(event) => finish(event)}
        onPointerCancel={(event) => finish(event, true)}
        onLostPointerCapture={() => {
          drag.current = null;
          setPosition(null);
        }}
      />
    </div>
  );
}
