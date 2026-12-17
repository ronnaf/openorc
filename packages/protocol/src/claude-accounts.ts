import { z } from "zod";

export const DEFAULT_CLAUDE_ACCOUNT = "claude-cli";

/** The reason the core and the apps give for what they hold back while accounts are kept separate. */
export const ACCOUNTS_KEPT_SEPARATE = "Settings keeps Claude accounts separate";

/** Why a group chat of Orclings on different Claude accounts takes no message while accounts are kept separate. */
export const GROUP_ACROSS_ACCOUNTS = `This group's Orclings work on different Claude accounts, and ${ACCOUNTS_KEPT_SEPARATE}, so it waits until that's off.`;

/** Why work can't start on the Claude account it carries over, `name`, once its project no longer uses it while accounts are kept separate. */
export function notCarriedOver(name: string): string {
  return `This project doesn't use ${name}, and ${ACCOUNTS_KEPT_SEPARATE}, so this can't start on another account.`;
}

export const ClaudeAccountId = z.string().min(1).max(100);

/**
 * The colors an account's Claude mark can take, so two accounts can be told apart wherever the mark stands for one:
 * mid-tones that hold on a light ground and a dark one. An account with none wears Claude's own.
 */
export const CLAUDE_ACCOUNT_COLORS: readonly { name: string; hex: string }[] = [
  { name: "Red", hex: "#e0605a" },
  { name: "Pink", hex: "#db6ba5" },
  { name: "Purple", hex: "#9b7be8" },
  { name: "Blue", hex: "#5b8fea" },
  { name: "Teal", hex: "#3fa7a0" },
  { name: "Green", hex: "#57b477" },
  { name: "Yellow", hex: "#c9a227" },
  { name: "Gray", hex: "#8c9099" },
];
export const ClaudeAccountColor = z.string().regex(/^#[0-9a-f]{6}$/);

export const ClaudeAccount = z.object({
  id: ClaudeAccountId,
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["cli", "managed"]),
  enabled: z.boolean(),
  createdAt: z.number(),
  /** The color of its Claude mark; Claude's own when it has none. */
  color: ClaudeAccountColor.optional(),
});
export type ClaudeAccount = z.infer<typeof ClaudeAccount>;

/**
 * The account the app's own work goes on with once `id` is removed: the default, or when that is the one removed, the
 * existing CLI login, else the first other enabled account. Null when no other account is enabled.
 */
export function accountAfterRemoval(accounts: readonly ClaudeAccount[], defaultId: string, id: string): string | null {
  if (defaultId !== id) return defaultId;
  const others = accounts.filter((account) => account.enabled && account.id !== id);
  return (others.find((account) => account.kind === "cli") ?? others[0])?.id ?? null;
}

export interface ClaudeAccountConnection extends ClaudeAccount {
  status: "ready" | "signed_out" | "signing_in" | "unavailable" | "disabled";
  email: string | null;
  organization: string | null;
  message: string | null;
}
export interface ClaudeAccounts {
  accounts: ClaudeAccountConnection[];
  defaultId: string;
}

export const claudeAccountRpcParams = {
  "claude.accounts.list": z.object({ refresh: z.boolean().optional() }),
  "claude.accounts.add": z.object({ name: ClaudeAccount.shape.name }),
  /** `color`: the account's mark takes it; null gives it Claude's own again. */
  "claude.accounts.update": z.object({
    id: ClaudeAccountId,
    name: ClaudeAccount.shape.name.optional(),
    enabled: z.boolean().optional(),
    makeDefault: z.literal(true).optional(),
    color: ClaudeAccountColor.nullable().optional(),
  }),
  "claude.accounts.login": z.object({ id: ClaudeAccountId }),
  "claude.accounts.cancelLogin": z.object({ id: ClaudeAccountId }),
  /** An added account; the existing CLI login stays. */
  "claude.accounts.remove": z.object({ id: ClaudeAccountId }),
};
export interface ClaudeAccountRpcResults {
  "claude.accounts.list": ClaudeAccounts;
  "claude.accounts.add": ClaudeAccount;
  "claude.accounts.update": ClaudeAccount;
  "claude.accounts.login": { started: boolean };
  "claude.accounts.cancelLogin": { cancelled: boolean };
  /** `movedTo`: the account the app's default, Orclings and other projects' work now use. */
  "claude.accounts.remove": { movedTo: string };
}
