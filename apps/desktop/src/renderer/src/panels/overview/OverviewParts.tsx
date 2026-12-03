import { useId, type ReactNode } from "react";
import { cn } from "../../lib/cn";

/** One group of a thread's Overview: its name over a card of rows, a hairline between each. */
export function OverviewSection({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="mb-2 px-3 text-xs text-ink-3">
        {label}
      </h2>
      <div className="divide-y divide-line rounded-xl bg-surface pl-3 pr-1.5">{children}</div>
    </section>
  );
}

/** A row's own layout, for a row that is a link or a button of its own. */
export const overviewRow = "flex min-h-10 w-full min-w-0 items-center gap-2.5 text-left text-sm text-ink";

export function OverviewRow({ children, tall, className }: { children: ReactNode; tall?: boolean; className?: string }) {
  return <div className={cn(overviewRow, tall && "min-h-14.5", className)}>{children}</div>;
}

/** The glyph a row starts with, in a slot of its own so every row's words start on one line. */
export function RowLead({ children }: { children: ReactNode }) {
  return <span className="grid size-4.5 shrink-0 place-items-center text-ink-3">{children}</span>;
}

/** Quiet words at a row's end, clear of the card's edge. */
export function RowEnd({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("shrink-0 pr-2 text-ink-3 tabular", className)}>{children}</span>;
}

/** One fact about where the thread works: its name, its value, and a quiet word after it. */
export function OverviewFact({ label, value, detail, tip, onClick }: { label: string; value: string; detail?: string | undefined; tip?: string | undefined; onClick?: (() => void) | undefined }) {
  const words = (
    <>
      <span className="w-21 shrink-0 text-ink-3">{label}</span>
      <span className="min-w-0 flex-1 truncate">{value}</span>
      {detail ? <RowEnd>{detail}</RowEnd> : null}
    </>
  );
  if (!onClick) return <OverviewRow>{words}</OverviewRow>;
  return (
    <button type="button" className={overviewRow} data-tip={tip} onClick={onClick}>
      {words}
    </button>
  );
}
