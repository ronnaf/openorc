import { percentLeft, type AllowanceWindow, type ProviderCredit } from "@openorc/protocol";
import { allowanceState, creditBalanceLabel, formatUsageTime, usageResetLabel } from "@openorc/client";
import type { UsageAccountReport } from "../lib/account-usage-data";
import type { UsageAmount } from "../lib/usage-rows";
import { AmountShare } from "./ContextUsage";

/** A limit's disc in a table of accounts. */
const USAGE_ICON = 16;

/** What a row says in place of amounts it has none of. */
export const emptyWords: Record<UsageAccountReport["status"], string> = {
  loading: "Reading usage",
  available: "No limits reported",
  unavailable: "No limits reported",
  disconnected: "Not signed in",
  error: "Couldn’t read usage",
};

/** Cloud accounts report on turns. Their successful readings stay current until another turn reports. */
export type Reading = "local" | "cloud" | "outdated";

export function readingOf(status: UsageAccountReport["status"], cloud: boolean): Reading {
  if (status === "error" || status === "disconnected" || status === "loading") return "outdated";
  return cloud ? "cloud" : "local";
}

/** Amber for an exhausted or out-of-date limit, and for one nearly used up. */
function limitTone(window: AllowanceWindow, shown: number | null, stale: boolean): "warn" | "low" | undefined {
  if (window.exhausted || stale) return "warn";
  return shown !== null && shown <= 10 ? "low" : undefined;
}

/**
 * Under a limit: out of date, or when it resets. A reading of OpenOrc Cloud's says when it was taken on its row, and a
 * reset already passed says nothing, since only a turn reads it again.
 */
function resetWords(window: AllowanceWindow, now: number, stale: boolean, reading: Reading, period?: string): string {
  if (stale) return "Out of date";
  if (window.resetsAt === null || (reading === "cloud" && window.resetsAt <= now)) return "";
  const label = usageResetLabel(window.resetsAt, now);
  return period ? label : label.replace(/^Resets /, "");
}

/** A balance: its figure, over its own name where the table has the width for it. */
function CreditCell({ credit, roomy }: { credit: ProviderCredit; roomy: boolean }) {
  return (
    <td className="usage-table-cell" data-tip={roomy ? undefined : credit.label}>
      <span className="usage-table-limit">
        <span className="usage-table-value tabular">{creditBalanceLabel(credit)}</span>
        <span className="usage-table-reset">{roomy ? credit.label : "Balance"}</span>
      </span>
    </td>
  );
}

/** The popover shows a bar for each reported share. Settings keeps its disc and additional detail. */
function LimitCell({ window, caption, now, reading, roomy, period }: { period?: string; window: AllowanceWindow; caption: string | undefined; now: number; reading: Reading; roomy: boolean }) {
  const left = percentLeft(window);
  const shown = left === null ? null : Math.round(left);
  const stale = reading === "outdated" || (reading === "local" && allowanceState(window, now).stale);
  const reset = resetWords(window, now, stale, reading, period);
  const showBoth = roomy || left === null;
  const showCaption = caption && (showBoth || !stale);
  const showReset = reset && (showBoth || !showCaption);
  return (
    <td
      className="usage-table-cell"
      data-tone={limitTone(window, shown, stale)}
      data-tip={[caption, window.resetsAt === null ? null : formatUsageTime(window.resetsAt)].filter(Boolean).join(" · ") || undefined}
    >
      <span className="usage-table-limit">
        {period && (
          <span className="usage-period" aria-hidden="true">
            {period}
          </span>
        )}
        {roomy && left !== null && <AmountShare fraction={left / 100} size={USAGE_ICON} />}
        <span className="usage-table-value tabular">{shown === null ? "Not reported" : `${shown}% left`}</span>
        {!roomy && left !== null && (
          <span className="usage-bar" aria-hidden="true">
            <span style={{ width: `${left}%` }} />
          </span>
        )}
        {showCaption && <span className="usage-table-reset">{caption}</span>}
        {showReset && <span className="usage-table-reset usage-table-date">{reset}</span>}
      </span>
    </td>
  );
}

/**
 * One amount in a table of accounts: a limit or a balance. A limit the account does not report says so, and a cell
 * past a row's amounts stays empty. A `roomy` table gives a named limit its own reset line and shows a balance's name.
 */
export function AmountCell({ amount, now, reading, period, roomy = false }: { period?: string; amount: UsageAmount | null | undefined; now: number; reading: Reading; roomy?: boolean }) {
  if (amount === undefined) return <td className="usage-table-cell" />;
  if (amount === null)
    return (
      <td className="usage-table-cell" data-empty>
        {period && (
          <span className="usage-period" aria-hidden="true">
            {period}
          </span>
        )}
        <span>Not reported</span>
      </td>
    );
  if ("credit" in amount) return <CreditCell credit={amount.credit} roomy={roomy} />;
  return <LimitCell period={period} window={amount.limit} caption={amount.caption} now={now} reading={reading} roomy={roomy} />;
}
