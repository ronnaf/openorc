import { Popover } from "@base-ui/react/popover";
import { PickerFlyout } from "./PickerFlyout";
import { harnessInfo, harnessName, percentLeft, sessionWindow, weeklyWindow, type HarnessId, type RpcParams, type SystemInfo } from "@openorc/protocol";
import { useEffect, useRef, useState } from "react";
import { USAGE_MAX_AGE_MS, usageParams } from "../lib/account-usage-data";
import { useRpc } from "../lib/client";
import { openProject, useRouter } from "../lib/router";
import { HarnessLogo } from "./HarnessLogo";
import { Check, ChevronRight, Lock, Orcling, Plus, Settings } from "./icons";
import { accountStatus, claudeUsageParams, type PickerAccounts } from "./ModelPickerAccounts";
import { providerHint, type PickerSection } from "./ModelPickerRail";

type Entry = {
  section: PickerSection;
  name: string;
  account?: PickerAccounts["accounts"][number];
  usage?: RpcParams<"providers.usage"> | undefined;
  reason?: string | undefined;
  status?: string | null | undefined;
  selected: boolean;
};

function Usage({ params }: { params: RpcParams<"providers.usage"> }) {
  const { data, isPending } = useRpc("providers.usage", params, { staleTime: USAGE_MAX_AGE_MS });
  if (isPending) return <span>Checking usage…</span>;
  if (data?.status === "disconnected") return <span>Not signed in</span>;
  if (!data?.windows || data.status === "error") return <span>Usage unavailable</span>;
  const limits = [sessionWindow(data.windows), weeklyWindow(data.windows)].map((window) => (window ? percentLeft(window) : null));
  if (limits.every((left) => left === null)) return null;
  return (
    <span className="picker-usage tabular">
      {limits.map((left, index) => {
        if (left === null) return null;
        const amount = Math.round(left);
        const label = index === 0 ? "5h" : "Week";
        return (
          <span key={label}>
            {index === 1 && limits[0] !== null && <span aria-hidden="true">·</span>}
            {label} <span className={amount <= 10 ? "text-warn" : "text-ink-2"}>{amount}%</span>
          </span>
        );
      })}
      left
    </span>
  );
}

function ProviderName({ entry, header }: { entry: Entry; header?: boolean }) {
  const { section, account, name, status, usage, reason, selected } = entry;
  const size = usage || status ? 28 : 18;
  return (
    <>
      {section === "orclings" ? <Orcling size={size} /> : <HarnessLogo id={section} size={size} tint={account?.color} />}
      <span className="picker-provider-words">
        <span className="picker-provider-name">
          <span className="truncate">{name}</span>
          {!header && selected && <Check size={14} />}
          {!header && !selected && reason && <Lock size={13} />}
        </span>
        {status ?? (usage ? <Usage params={usage} /> : null)}
      </span>
    </>
  );
}

interface ProviderProps {
  section: PickerSection;
  enabled: readonly HarnessId[];
  accounts: PickerAccounts | undefined;
  orclings: boolean;
  system: SystemInfo | undefined;
  cloud: boolean;
  claudeAccountId: string | undefined;
  disabled: boolean;
  boundary: Element | undefined;
  previewAccountId: string | undefined;
  onChoose: (section: PickerSection, accountId?: string) => void;
}

export function ComposerProviders({ section, enabled, accounts, orclings, system, cloud, claudeAccountId, disabled, boundary, previewAccountId, onChoose }: ProviderProps) {
  const [open, setOpen] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const clear = useRef(accounts?.clearError);
  clear.current = accounts?.clearError;
  useEffect(() => () => clear.current?.(), []);
  const entries: Entry[] = orclings ? [{ section: "orclings", name: "Orclings", selected: section === "orclings" }] : [];
  for (const id of enabled) {
    if (accounts?.accounts.length && (accounts.section ?? "claude") === id) {
      const previewBlocked = accounts.canPreviewWhileBlocked ? undefined : accounts.blocked;
      for (const account of accounts.accounts) {
        const current = account.id === accounts.current;
        const status = accountStatus[account.status];
        entries.push({
          section: id,
          name: account.name,
          account,
          selected: section === id && account.id === (previewAccountId ?? accounts.current),
          status: account.id === accounts.outside ? "Not in this project" : status,
          reason: current ? undefined : (status ?? previewBlocked),
          usage: accounts.usage?.(account.id) ?? (accounts.cloud ? undefined : claudeUsageParams(account.id)),
        });
      }
      continue;
    }
    const info = !cloud && system ? harnessInfo(system, id) : null;
    const status = providerHint(info);
    const usage = (cloud || info) && !status && (id === "codex" || id === "claude") ? usageParams({ provider: id, cloud, claudeAccountId }) : undefined;
    entries.push({ section: id, name: harnessName(id), selected: section === id, status, usage });
  }
  const active = entries.find((item) => item.selected) ?? entries.find((item) => item.section === section);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="picker-provider picker-provider-trigger"
        aria-label="Provider & account"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {active ? <ProviderName entry={active} header /> : "Provider & account"}
        <ChevronRight size={15} className="picker-provider-arrow" />
      </Popover.Trigger>
      <PickerFlyout boundary={boundary} align="start" title="Provider & account" groupLabel="Model providers" selected={selected} onClose={() => setOpen(false)}>
        {entries.map((entry) => (
          <button
            key={entry.section + ":" + (entry.account?.id ?? "")}
            type="button"
            ref={entry.selected ? selected : undefined}
            className="model-picker-row picker-provider"
            aria-pressed={entry.selected}
            aria-disabled={Boolean(entry.reason || disabled)}
            aria-description={entry.reason}
            data-tip={entry.name}
            data-tip-detail={entry.reason}
            onClick={() => {
              if (entry.reason || disabled) return;
              setOpen(false);
              onChoose(entry.section, entry.account?.id);
            }}
          >
            <ProviderName entry={entry} />
          </button>
        ))}
        {accounts?.project ? (
          <button type="button" className="model-picker-text-action" onClick={() => openProject(accounts.project!.id)}>
            {accounts.project.name}’s accounts
          </button>
        ) : null}
        <div className="flex items-center justify-between">
          {!cloud ? (
            <button type="button" className="model-picker-text-action" onClick={() => useRouter.getState().navigate({ view: "settings" })}>
              <Plus size={14} /> Add providers
            </button>
          ) : null}
          {accounts ? (
            <button
              type="button"
              className="model-picker-reset ml-auto"
              aria-label="Manage accounts"
              data-tip="Manage accounts"
              onClick={() => useRouter.getState().navigate({ view: "settings", section: accounts.manage ?? "connections" })}
            >
              <Settings size={15} />
            </button>
          ) : null}
        </div>
      </PickerFlyout>
    </Popover.Root>
  );
}
