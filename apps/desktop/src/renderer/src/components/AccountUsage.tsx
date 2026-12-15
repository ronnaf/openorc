import { Popover } from "@base-ui/react/popover";
import { weeklyWindow, percentLeft } from "@openorc/protocol";
import { meteredWindows } from "@openorc/client";
import { useEffect, useState } from "react";
import { CoversPreview } from "../lib/browser-preview";
import { useUsageAccounts, type UsageAccountReport } from "../lib/account-usage-data";
import { useRouter } from "../lib/router";
import { usageRows } from "../lib/usage-rows";
import { floatingGround } from "../lib/use-anchor-ground";
import { HarnessLogo } from "./HarnessLogo";
import { AmountCell, emptyWords, readingOf } from "./UsageAmount";
import { ArrowUpRight, Signal } from "./icons";
import { Tooltip } from "./ui";

const MARK = 18;

function noteWords(failed: boolean, answered: boolean): string {
  if (failed) return "Couldn’t read usage";
  return answered ? "No limits reported" : "Reading usage";
}

function UsageTable({ read }: { read: ReturnType<typeof useUsageAccounts> }) {
  const now = useNow();
  return (
    <div className="usage-table-wrap">
      {read.accounts.length > 0 ? (
        <LimitsTable accounts={read.accounts} now={now} />
      ) : (
        <p className="usage-table-note" role="status">
          {noteWords(read.failed, !read.pending)}
        </p>
      )}
      {read.accounts.length > 0 && read.failed && (
        <p className="usage-table-note" role="status">
          Couldn’t load all accounts
        </p>
      )}
      {read.accounts.map(
        (account, index) =>
          account.status === "error" && (
            <button key={account.id} type="button" className="usage-table-more no-drag" onClick={() => void read.retry(index)}>
              Retry {account.name} usage
            </button>
          ),
      )}
      <Popover.Close className="usage-table-more no-drag" onClick={() => useRouter.getState().navigate({ view: "settings", section: "usage" })}>
        Usage in Settings <ArrowUpRight size={14} />
      </Popover.Close>
    </div>
  );
}

/** The time a table's resets count from, moved on every half minute. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function LimitsTable({ accounts, now }: { accounts: UsageAccountReport[]; now: number }) {
  const rows = usageRows(accounts);
  return (
    <table className="usage-table">
      <thead className="sr-only">
        <tr>
          <th scope="col">Account</th>
          {rows.some((row) => row.headed) ? (
            <>
              <th scope="col">5 hours</th>
              <th scope="col">Week</th>
            </>
          ) : (
            <td colSpan={2} />
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ account, key, detail, cells, more, headed }) => {
          const reading = readingOf(account.status, Boolean(account.cloud));
          return (
            <tr key={key} aria-busy={account.status === "loading"} data-more={more || undefined}>
              <th scope="row">
                {more ? null : (
                  <span className="usage-table-account">
                    <HarnessLogo id={account.provider} size={18} tint={account.tint} className="shrink-0" />
                    <span className="usage-table-name">
                      <span className="truncate">{account.name}</span>
                      {detail ? <span className="usage-table-plan">{detail}</span> : null}
                    </span>
                  </span>
                )}
              </th>
              {cells.length ? (
                <>
                  <AmountCell amount={cells[0]} period={headed ? "5 hours" : undefined} now={now} reading={reading} />
                  <AmountCell amount={cells[1]} period={headed ? "Weekly" : undefined} now={now} reading={reading} />
                </>
              ) : (
                <td className="usage-table-cell" data-empty colSpan={2}>
                  {emptyWords[account.status]}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function lowestWeeklyAllowance(accounts: UsageAccountReport[]) {
  let lowest: { name: string; left: number } | undefined;
  for (const account of accounts) {
    if (account.status !== "available") continue;
    const week = weeklyWindow(meteredWindows(account.provider, account.windows));
    const left = week && percentLeft(week);
    if (left != null && (!lowest || left < lowest.left)) lowest = { name: account.name, left };
  }
  return lowest;
}

export function AccountUsage() {
  const read = useUsageAccounts({ includeCloud: true });
  const lowest = lowestWeeklyAllowance(read.accounts);
  const label = lowest ? `${lowest.name}: ${Math.round(lowest.left)}% left this week` : "Account usage";
  return (
    <Popover.Root>
      <Tooltip label={label} side="top">
        <Popover.Trigger className="sidebar-tool sidebar-usage no-drag" data-low={(lowest && Math.round(lowest.left) <= 10) || undefined} aria-label={label}>
          {lowest ? <UsageRing left={lowest.left} /> : <Signal size={MARK} />}
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <CoversPreview />
        <Popover.Positioner side="top" align="start" sideOffset={6} collisionPadding={8} className="z-50">
          <Popover.Popup ref={floatingGround} className="floating-popover account-usage-popup" aria-label="Usage">
            <UsageTable read={read} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function UsageRing({ left }: { left: number }) {
  return (
    <svg width={MARK} height={MARK} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="9" cy="9" r="7" opacity="0.22" />
      <circle cx="9" cy="9" r="7" pathLength="100" strokeDasharray={`${left} 100`} transform="rotate(-90 9 9)" />
    </svg>
  );
}
