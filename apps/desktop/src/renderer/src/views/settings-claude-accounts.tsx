import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { useState, type CSSProperties } from "react";
import { accountAfterRemoval, CLAUDE_ACCOUNT_COLORS, type ClaudeAccountConnection, type ClaudeAccounts } from "@openorc/protocol";
import { HarnessLogo } from "../components/HarnessLogo";
import { ChevronDown, MoreHorizontal, Plus } from "../components/icons";
import { menuItem, menuPopup, menuSeparator } from "../components/menu";
import { Button, Dialog, IconButton, Input } from "../components/ui";
import { CoversPreview } from "../lib/browser-preview";
import { useRpc, useRpcMutation } from "../lib/client";
import { floatingGround } from "../lib/use-anchor-ground";
import { Section, Status, Toggle, usePreference } from "./settings-shared";
import "./settings-claude-accounts.css";

export function ClaudeAccountSettings({ active }: { active: boolean }) {
  const accounts = useRpc(
    "claude.accounts.list",
    {},
    { enabled: active, refetchInterval: (query) => (active && query.state.data?.accounts.some((account) => account.status === "signing_in") ? 1500 : false) },
  );
  const refresh = useRpcMutation("claude.accounts.list");
  const add = useRpcMutation("claude.accounts.add");
  const login = useRpcMutation("claude.accounts.login");
  const [name, setName] = useState("");
  const error = accounts.error ?? refresh.error ?? add.error ?? login.error;
  return (
    <Section title="Claude accounts" flush>
      <div className="settings-toolbar">
        <p>The default applies to new threads.</p>
        <Button size="sm" disabled={refresh.isPending} onClick={() => refresh.mutate({ refresh: true })}>
          Refresh accounts
        </Button>
      </div>
      <div className="settings-account-list" data-plane aria-description="Each account keeps its own Claude login, settings, plugins, and usage. Existing threads keep their account.">
        {accounts.data?.accounts.map((account) => (
          <AccountRow key={account.id} account={account} list={accounts.data} />
        ))}
        <details className="settings-account-add">
          <summary aria-label="Add account">
            <Plus size={16} />
            <span>Add account</span>
            <ChevronDown size={14} className="settings-agent-chevron" />
          </summary>
          <form
            className="settings-account-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || add.isPending) return;
              add.mutate(
                { name: name.trim() },
                {
                  onSuccess: (account) => {
                    setName("");
                    login.mutate({ id: account.id });
                  },
                },
              );
            }}
          >
            <label className="settings-account-label">
              Account name
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="Work, Personal, Client…" required />
            </label>
            <Button size="sm" type="submit" disabled={!name.trim() || add.isPending || login.isPending}>
              Add account and sign in
            </Button>
          </form>
        </details>
      </div>
      <AccountPreferences several={(accounts.data?.accounts.filter((account) => account.enabled).length ?? 0) > 1} />
      {accounts.isPending ? <p className="settings-note">Checking accounts…</p> : null}
      {error ? (
        <p role="alert" className="text-sm text-bad mt-2">
          {error.message}
        </p>
      ) : null}
    </Section>
  );
}

/** Shown with two enabled accounts, and while accounts are kept separate so the setting can always be turned off. */
function AccountPreferences({ several }: { several: boolean }) {
  const preference = usePreference("app.settings.set");
  const separate = preference.value.claudeAccountsSeparate ?? false;
  if (!several && !separate) return null;
  return (
    <div className="settings-group settings-account-preferences">
      <Toggle
        label="Keep accounts separate"
        hint={`Agents and Orclings only see and reach work on their own account, no conversation or task moves to another account, Claude's file tools can't open other accounts' folders (unless OpenOrc runs on Windows itself rather than in WSL), and each account keeps its own Claude memory from now on; memories saved earlier stay with the existing CLI login.${separate ? " Turning this off moves each account's memories into the shared folder for good; one whose file name is already used there stays with its account." : ""}`}
        checked={separate}
        disabled={preference.disabled}
        onChange={(claudeAccountsSeparate) => void preference.commit({ claudeAccountsSeparate })}
      />
      <Toggle
        label="Switch accounts at usage limits"
        hint={separate ? "Off while accounts are kept separate." : "Continue with the account that has the most 5-hour usage left. Projects with their own accounts use their own setting."}
        checked={!separate && (preference.value.claudeAccountAutoSwitch ?? false)}
        disabled={preference.disabled || separate}
        onChange={(claudeAccountAutoSwitch) => void preference.commit({ claudeAccountAutoSwitch })}
      />
    </div>
  );
}

function AccountRow({ account, list }: { account: ClaudeAccountConnection; list: ClaudeAccounts }) {
  const isDefault = list.defaultId === account.id;
  const update = useRpcMutation("claude.accounts.update");
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState(account.name);
  const [editing, setEditing] = useState(false);
  return (
    <div className="settings-account-row" role="group" aria-label={account.name}>
      <div className="settings-account-identity">
        <AccountColor account={account} />
        <div className="min-w-0">
          <div className="settings-account-title">
            <h3>{account.name}</h3>
            {isDefault ? <span className="settings-account-default">Default</span> : null}
          </div>
          <p className="settings-account-meta">{accountMeta(account)}</p>
        </div>
      </div>
      <AccountActions
        account={account}
        isDefault={isDefault}
        onRename={() => {
          setName(account.name);
          setEditing(true);
        }}
        onRemove={() => setRemoving(true)}
      />
      {removing ? <RemoveAccountDialog account={account} list={list} onClose={() => setRemoving(false)} /> : null}
      {account.message ? (
        <p className="settings-account-feedback" role="status">
          {account.message}
        </p>
      ) : null}
      {update.error ? (
        <p className="settings-account-feedback text-bad" role="alert">
          {update.error.message}
        </p>
      ) : null}
      {editing ? (
        <form
          className="settings-account-form settings-account-rename"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || update.isPending) return;
            update.mutate({ id: account.id, name: name.trim() }, { onSuccess: () => setEditing(false) });
          }}
        >
          <label className="settings-account-label">
            Account name
            <Input aria-label={`Name for ${account.name}`} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoFocus required />
          </label>
          <Button size="sm" type="submit" disabled={!name.trim() || update.isPending}>
            Save name
          </Button>
          <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </form>
      ) : null}
    </div>
  );
}

/**
 * The account's Claude mark in its color, which is how the model picker and the composer tell accounts apart. Pressing
 * it offers the colors: Claude's own first, then the rest; the choice is kept as it is pressed.
 */
function AccountColor({ account }: { account: ClaudeAccountConnection }) {
  const update = useRpcMutation("claude.accounts.update");
  const [open, setOpen] = useState(false);
  const choose = (color: string | null) => {
    update.mutate({ id: account.id, color });
    setOpen(false);
  };
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className="settings-account-mark" aria-label={`Logo color for ${account.name}`} data-tip="Logo color">
        <HarnessLogo id="claude" size={20} tint={account.color} />
      </Popover.Trigger>
      <Popover.Portal>
        <CoversPreview />
        <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} className="z-40">
          <Popover.Popup ref={floatingGround} className="floating-popover settings-account-colors" aria-label={`Logo color for ${account.name}`}>
            <button type="button" aria-pressed={!account.color} aria-label="Claude’s own" data-tip="Claude’s own" className="settings-account-swatch" onClick={() => choose(null)}>
              <HarnessLogo id="claude" size={16} />
            </button>
            {CLAUDE_ACCOUNT_COLORS.map((color) => (
              <button
                key={color.hex}
                type="button"
                aria-pressed={account.color === color.hex}
                aria-label={color.name}
                data-tip={color.name}
                className="settings-account-swatch"
                style={{ "--swatch": color.hex } as CSSProperties}
                onClick={() => choose(color.hex)}
              />
            ))}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Who an account signs in as, or what kind of login it is before it has signed in. */
export function accountMeta(account: ClaudeAccountConnection): string {
  return (
    [account.email, account.organization].filter(Boolean).join(" · ") ||
    (account.kind === "cli" ? "Uses your existing Claude Code login and configuration." : "Separate Claude Code login and configuration.")
  );
}

export const connectionLabels: Record<ClaudeAccountConnection["status"], string> = {
  ready: "Connected",
  signing_in: "Signing in…",
  disabled: "Disabled",
  signed_out: "Sign in needed",
  unavailable: "CLI unavailable",
};

type AccountMutation<M extends "claude.accounts.update" | "claude.accounts.login"> = ReturnType<typeof useRpcMutation<M>>;

/**
 * More for an account: make it the default, rename it, sign in again, switch it off or on, remove it. The changes are
 * the row's own, which says when one fails.
 */
function AccountMenu({
  account,
  isDefault,
  update,
  login,
  onRename,
  onRemove,
}: {
  account: ClaudeAccountConnection;
  isDefault: boolean;
  update: AccountMutation<"claude.accounts.update">;
  login: AccountMutation<"claude.accounts.login">;
  onRename: () => void;
  onRemove: () => void;
}) {
  const signingIn = account.status === "signing_in";
  return (
    <Menu.Root>
      <Menu.Trigger render={<IconButton aria-label={`More for ${account.name}`} size="sm" />}>
        <MoreHorizontal size={16} />
      </Menu.Trigger>
      <Menu.Portal>
        <CoversPreview />
        <Menu.Positioner sideOffset={6} align="end" className="z-40" collisionPadding={8}>
          <Menu.Popup ref={floatingGround} className={menuPopup}>
            {!isDefault && account.enabled ? (
              <Menu.Item className={menuItem} disabled={update.isPending} onClick={() => update.mutate({ id: account.id, makeDefault: true })}>
                Make default
              </Menu.Item>
            ) : null}
            <Menu.Item className={menuItem} disabled={update.isPending} onClick={onRename}>
              Rename
            </Menu.Item>
            {account.enabled && account.status === "ready" ? (
              <Menu.Item className={menuItem} disabled={login.isPending} onClick={() => login.mutate({ id: account.id })}>
                Sign in again
              </Menu.Item>
            ) : null}
            {!isDefault || account.kind === "managed" ? <Menu.Separator className={menuSeparator} /> : null}
            {!isDefault ? (
              <Menu.Item className={menuItem} disabled={update.isPending || signingIn} onClick={() => update.mutate({ id: account.id, enabled: !account.enabled })}>
                {account.enabled ? "Disable" : "Enable"}
              </Menu.Item>
            ) : null}
            {account.kind === "managed" ? (
              <Menu.Item className={menuItem} disabled={signingIn} onClick={onRemove}>
                Remove…
              </Menu.Item>
            ) : null}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function AccountActions({ account, isDefault, onRename, onRemove }: { account: ClaudeAccountConnection; isDefault: boolean; onRename: () => void; onRemove: () => void }) {
  const update = useRpcMutation("claude.accounts.update");
  const login = useRpcMutation("claude.accounts.login");
  const cancel = useRpcMutation("claude.accounts.cancelLogin");
  const error = update.error ?? login.error ?? cancel.error;
  const signingIn = account.status === "signing_in";
  const needsSignIn = account.enabled && !signingIn && account.status !== "ready";
  return (
    <>
      <div className="settings-account-actions">
        <Status ok={account.status === "ready"}>{connectionLabels[account.status]}</Status>
        {signingIn ? (
          <Button size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate({ id: account.id })}>
            Cancel sign-in
          </Button>
        ) : null}
        {needsSignIn ? (
          <Button size="sm" disabled={login.isPending} onClick={() => login.mutate({ id: account.id })}>
            Sign in
          </Button>
        ) : null}
        <AccountMenu account={account} isDefault={isDefault} update={update} login={login} onRename={onRename} onRemove={onRemove} />
      </div>
      {error ? (
        <p className="settings-account-feedback text-bad" role="alert">
          {error.message}
        </p>
      ) : null}
    </>
  );
}

/** Where a removed account's work goes on. Kept separate, its conversations stay, since a moved one takes its history along. */
function removalOutcome(next: ClaudeAccountConnection | undefined, separate: boolean): string {
  if (!next) return `Enable another account first, so its ${separate ? "schedules" : "conversations"} have one to move to.`;
  const where = `“${next.name}”, or to their project’s default when the project uses its own accounts`;
  if (separate) return `Accounts are kept separate, so its conversations and Orclings stay with it and can’t continue. Its schedules move to ${where}.`;
  return `Its conversations, Orclings and schedules move to ${where}.`;
}

/** Confirms removing an added account: what is deleted, and which account its work goes on with. */
function RemoveAccountDialog({ account, list, onClose }: { account: ClaudeAccountConnection; list: ClaudeAccounts; onClose: () => void }) {
  const remove = useRpcMutation("claude.accounts.remove");
  const separate = usePreference("app.settings.set").value.claudeAccountsSeparate ?? false;
  const next = list.accounts.find((entry) => entry.id === accountAfterRemoval(list.accounts, list.defaultId, account.id));
  const close = () => {
    if (!remove.isPending) onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())} title={`Remove “${account.name}”?`}>
      <p className="text-base text-ink-2 mb-3">Claude signs it out, and its folder on this Mac is deleted with its {separate ? "settings, sessions and memories" : "settings"}.</p>
      <p className="text-base text-ink-2 mb-3">{removalOutcome(next, separate)}</p>
      {remove.error ? (
        <p role="alert" className="text-sm text-bad mb-3 break-words">
          {remove.error.message}
        </p>
      ) : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button disabled={remove.isPending} onClick={close}>
          Cancel
        </Button>
        <Button variant="danger" disabled={!next || remove.isPending} onClick={() => remove.mutate({ id: account.id }, { onSuccess: onClose })}>
          {remove.isPending ? "Removing…" : "Remove"}
        </Button>
      </div>
    </Dialog>
  );
}
