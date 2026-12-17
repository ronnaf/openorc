import { cn } from "../lib/cn";
import { Check, ChevronRight, FileDiff, GitPullRequest, Globe, Lightbulb, List, ListOrdered, Terminal, Upload, WorkDelegate, Workflow, X } from "./icons";
import type { ReceiptItem } from "@openorc/client";

/** A pull request reads as one; a push, a commit or a failure on the way reads as sending. */
function itemIcon(item: ReceiptItem) {
  if (item.failed) return X;
  if (item.kind === "git") return item.label.startsWith("#") ? GitPullRequest : Upload;
  // Steps keep their list, live or done: a check means what passed.
  if (item.kind === "steps") return ListOrdered;
  return { thought: Lightbulb, check: Terminal, tests: Check, changes: FileDiff, agents: WorkDelegate, sources: Globe }[item.kind];
}

/**
 * What a turn's work came to, as one quiet row of icons and words under its head: the pull request it opened, the
 * size of its changes, its last tests. The row is the work's disclosure: clicking it opens the steps below.
 */
export function TurnReceipt({ items, open, controls, onToggle }: { items: ReceiptItem[]; open: boolean; controls: string; onToggle: () => void }) {
  return (
    <button type="button" className="turn-receipt" aria-expanded={open} aria-controls={controls} aria-label={items.map((item) => item.label).join(", ") || "Work"} onClick={onToggle}>
      {items.map((item, index) => {
        const Icon = itemIcon(item);
        return (
          <span key={`${item.kind}:${item.label}`} className="turn-receipt-item" data-kind={item.kind} data-tone={item.failed ? "bad" : undefined}>
            <Icon size={15} />
            {item.label}
            {/* The chevron ends the last item's words, as a sentence's does, and wraps with them. */}
            {index === items.length - 1 ? <ReceiptChevron open={open} /> : null}
          </span>
        );
      })}
      {items.length ? null : <ReceiptChevron open={open} />}
    </button>
  );
}

function ReceiptChevron({ open }: { open: boolean }) {
  return <ChevronRight size={12} className={cn("turn-receipt-chevron", open && "rotate-90")} />;
}

/** Swaps the work's sentences for its timeline and back, in place: the receipt row's other end. */
export function ViewSwap({ timeline, hidden, onSwap }: { timeline: boolean; hidden: boolean; onSwap: () => void }) {
  return (
    <button type="button" className="work-view-swap" hidden={hidden} onClick={onSwap}>
      <span className="motion-swap">
        <span aria-hidden={timeline || undefined}>
          <Workflow size={15} />
          Timeline
        </span>
        <span aria-hidden={!timeline || undefined}>
          <List size={15} />
          Summary
        </span>
      </span>
    </button>
  );
}
