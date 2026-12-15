import { harnessInfo, harnessInstalled, harnessLoggedIn, harnessName, type HarnessId, type SystemInfo } from "@openorc/protocol";
import { useId, useLayoutEffect, useRef } from "react";
import { useScrollEdges } from "../lib/use-scroll-edges";
import { HarnessLogo } from "./HarnessLogo";
import { fastStatus } from "./ModelPickerEffort";
import { Orcling as OrclingIcon, Zap } from "./icons";
import type { RailAccount } from "./ModelPickerAccounts";
import { useHostedControlReason } from "./HostedConversationBoundary";
import { HostedControlReason } from "./HostedControlReason";

export type PickerSection = HarnessId | "orclings";

export function providerHint(status: ReturnType<typeof harnessInfo> | null): string | null {
  if (status && !harnessInstalled(status)) return "Not installed";
  if (status && !harnessLoggedIn(status)) return "Sign in";
  return null;
}

type FastOption = { active: boolean; blocked: boolean; hint: string; disabled: boolean; onToggle: () => void };

export function ModelPickerRail({
  section,
  onSectionChange,
  enabled,
  orclings,
  system,
  fast,
  accounts,
}: {
  section: PickerSection;
  onSectionChange: (section: PickerSection) => void;
  enabled: readonly HarnessId[];
  orclings: boolean;
  system: SystemInfo | undefined;
  fast: FastOption | null;
  /** This Mac's Claude accounts, each with its own mark in place of Claude's one; choosing one shows Claude's models on it. */
  accounts?: { entries: RailAccount[]; choose: (id: string) => void } | null;
}) {
  const selected = useRef<HTMLButtonElement>(null);
  const edges = useScrollEdges();
  const fastDescriptionId = useId();
  const fastReason = useHostedControlReason("speed");
  useLayoutEffect(() => {
    selected.current?.scrollIntoView?.({ block: "nearest" });
  }, [section]);

  return (
    <div className="model-picker-rail" role="group" aria-label="Model providers">
      <div {...edges} className="model-picker-providers scroll-edges">
        {orclings ? (
          <button
            ref={section === "orclings" ? selected : undefined}
            type="button"
            className="model-picker-rail-button"
            aria-label="Orclings"
            aria-pressed={section === "orclings"}
            data-tip="Orclings"
            onClick={() => onSectionChange("orclings")}
          >
            <OrclingIcon size={20} />
          </button>
        ) : null}
        {enabled.map((id) => {
          if (id === "claude" && accounts)
            return accounts.entries.map((account) => (
              <button
                key={account.id}
                ref={section === id && account.current ? selected : undefined}
                type="button"
                className="model-picker-rail-button"
                aria-label={account.label}
                aria-pressed={section === id && account.current}
                data-tip={account.tip}
                disabled={account.disabled}
                onClick={() => {
                  onSectionChange(id);
                  if (!account.current) accounts.choose(account.id);
                }}
              >
                <HarnessLogo id={id} size={20} tint={account.color} />
              </button>
            ));
          const hint = providerHint(system ? harnessInfo(system, id) : null);
          const label = `${harnessName(id)}${hint ? ` · ${hint}` : ""}`;
          return (
            <button
              key={id}
              ref={section === id ? selected : undefined}
              type="button"
              className="model-picker-rail-button"
              aria-label={label}
              aria-pressed={section === id}
              data-tip={label}
              onClick={() => onSectionChange(id)}
            >
              <HarnessLogo id={id} size={20} />
            </button>
          );
        })}
      </div>
      {fast ? <RailFast fast={fast} reason={fastReason} descriptionId={fastDescriptionId} /> : null}
    </div>
  );
}

/** Fast mode at the rail's end: dimmed with its reason where the conversation can't use it. */
function RailFast({ fast, reason, descriptionId }: { fast: FastOption; reason: string | null; descriptionId: string }) {
  if (reason)
    return (
      <HostedControlReason label="Fast mode" reason={reason}>
        <button type="button" className="model-picker-rail-button model-picker-fast" aria-label="Fast mode" disabled>
          <Zap size={20} />
        </button>
      </HostedControlReason>
    );
  return (
    <>
      <button
        type="button"
        className="model-picker-rail-button model-picker-fast"
        aria-label="Fast mode"
        aria-pressed={fast.active}
        data-blocked={fast.blocked || undefined}
        aria-describedby={descriptionId}
        data-tip={`${fast.active ? "Turn off" : "Request"} Fast mode. ${fast.hint}`}
        disabled={fast.disabled}
        onClick={fast.onToggle}
      >
        <Zap size={20} />
      </button>
      <span className="sr-only" id={descriptionId}>
        {fastStatus(fast.active, fast.blocked)}
        {fast.hint}
      </span>
    </>
  );
}
