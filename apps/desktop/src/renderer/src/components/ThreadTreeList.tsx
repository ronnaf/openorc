import { isSubagentThread, type ThreadSummary } from "@openorc/protocol";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { subagentsFoldKey, subthreadStatuses, threadAncestors, threadBranchPath, threadPageBranchPath, threadChildren, threadTreeRows, type ThreadTreeRow } from "@openorc/client";
import { sidebarSubagents, useLayout } from "../lib/layout";
import { ChevronDown, ChevronRight } from "./icons";
import { rowHasState, ThreadRow, type RowProject } from "./ThreadLibraryRow";

export function ThreadTreeList({
  roots,
  all,
  activeId,
  projects,
  childLimits,
  onShowMore,
}: {
  roots: ThreadSummary[];
  all: ThreadSummary[];
  activeId: string | null;
  /** Each project's name, for a list that mixes projects, so its rows say whose they are. */
  projects?: ReadonlyMap<string, RowProject>;
  childLimits?: Readonly<Record<string, number>>;
  onShowMore?: (projectId: string, parentId: string) => void;
}) {
  const saved = useLayout((state) => state.collapsed);
  const toggle = useLayout((state) => state.toggleThreadChildren);
  const ancestorsKey = JSON.stringify([...threadAncestors(all, activeId ? [activeId] : [])].sort());
  useLayoutEffect(() => {
    useLayout.getState().revealThreads(JSON.parse(ancestorsKey) as string[]);
  }, [activeId, ancestorsKey]);
  const subagents = useLayout(sidebarSubagents);
  const rows = new Map(threadTreeRows(roots, all, saved, activeId ? [activeId] : [], childLimits, subagents).map((row) => [row.thread.id, row]));
  const children = threadChildren(all);
  const subthreads = subthreadStatuses(all);
  const visited = new Set<string>();
  // Opening a parent's subagents reads on past its first few sub threads, unless the person already asked for more.
  const foldSubagents = ({ thread, subagents: group }: ThreadTreeRow) => {
    useLayout.getState().toggleCollapsed(subagentsFoldKey(thread.id));
    if (!group?.open && !(thread.id in (childLimits ?? {}))) onShowMore?.(thread.projectId, thread.id);
  };
  /** Whether rows come after a parent's subagents' label: some of them listed, or its row for what it holds back. */
  const trails = (row: ThreadTreeRow, agents: readonly ThreadSummary[]) => agents.some((child) => rows.has(child.id)) || Boolean(row.hiddenChildren);
  const render = (thread: ThreadSummary): ReactNode => {
    const row = rows.get(thread.id);
    if (!row || visited.has(thread.id)) return null;
    visited.add(thread.id);
    const { depth, hasChildren, expanded } = row;
    const project = projects?.get(thread.projectId);
    const below = subthreads.get(thread.id) ?? null;
    const kids = children.get(thread.id) ?? [];
    const agents = kids.filter(isSubagentThread);
    return (
      <div key={thread.id} className="sidebar-tree-node" data-child={depth > 0 || undefined}>
        <BranchRow row={row} marked={rowHasState(thread, below) || (hasChildren && expanded)} onToggle={hasChildren ? () => toggle(thread.id, expanded) : undefined}>
          <ThreadRow thread={thread} subthreads={below} active={activeId === thread.id} compact={depth > 0} project={project} roots={hasChildren && expanded} />
        </BranchRow>
        {expanded && hasChildren ? (
          <div className="sidebar-tree-children" data-capped={depth >= 3 || undefined}>
            {kids.filter((child) => !isSubagentThread(child)).map(render)}
            {row.subagents ? <SubagentsLabel row={row} follows={trails(row, agents)} onToggle={() => foldSubagents(row)} /> : null}
            {agents.map(render)}
            {row.hiddenChildren ? (
              <BranchRow row={row} paging>
                <button className="browser-load-more" aria-label={`Show ${row.hiddenChildren} more in ${thread.title}`} onClick={() => onShowMore?.(thread.projectId, thread.id)}>
                  Show {row.hiddenChildren} more
                </button>
              </BranchRow>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };
  return roots.map(render);
}

/**
 * The label a parent's subagents stand under, apart from the threads a person can talk to: the word, how many, and a
 * chevron, in the day labels' ink and size with their hairline. It starts folded; pressing it lists them or folds them
 * away again. `follows`: rows come after it, so the parent's branch runs on through it.
 */
function SubagentsLabel({ row, follows, onToggle }: { row: ThreadTreeRow; follows: boolean; onToggle: () => void }) {
  const { count = 0, open = false } = row.subagents ?? {};
  return (
    <BranchRow row={row} paging label through={follows}>
      <button
        type="button"
        className="sidebar-subagents-toggle no-drag"
        aria-expanded={open}
        aria-label={`${open ? "Hide" : "Show"} ${count} ${count === 1 ? "subagent" : "subagents"} of ${row.thread.title}`}
        onClick={onToggle}
      >
        Subagents
        <span className="tabular">{count}</span>
        <ChevronRight size={12} className="sidebar-subagents-chevron" />
      </button>
    </BranchRow>
  );
}

/** The branch starts under the parent title and ends before the child's state mark, 24px ahead of its title. */
const MARK_X = 16;
const STEP = 24;
const END_INSET = 4;
/** The mark's 16px slot and the 8px after it: a child with no mark has its branch run on across them to its title. */
const LEAD = 24;

/**
 * A row of the tree with its share of the branch lines drawn over its lead. A parent carries its disclosure at the end
 * of its title line, where the phone keeps it: the chevron points down while its sub threads are folded and turns up
 * as they open.
 */
function BranchRow({
  row,
  children,
  marked = true,
  paging = false,
  label = false,
  through = false,
  onToggle,
}: {
  row: ThreadTreeRow;
  children: ReactNode;
  marked?: boolean;
  /** A row of the parent's own among its sub threads, not a thread: what it holds back, or its subagents' label. */
  paging?: boolean;
  label?: boolean;
  /** The parent's branch runs past this row to rows after it. */
  through?: boolean;
  onToggle?: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ height: 32, mid: 16, title: 16 });
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const measure = () => {
      const bounds = node.getBoundingClientRect();
      const scale = bounds.height / node.offsetHeight;
      const center = (part: Element | null) => {
        const box = part?.getBoundingClientRect();
        return box ? (box.top - bounds.top + box.height / 2) / scale : node.offsetHeight / 2;
      };
      if (scale)
        setSize({
          height: node.offsetHeight,
          mid: center(node.querySelector(".thread-preview-heading")),
          title: center(node.querySelector(".thread-preview-heading")),
        });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  // A parent's row for what it holds back is a step in, with its sub threads; alone under the parent it is the
  // parent's own line, and starts where the parent's title does.
  const alone = paging && !label && !row.visibleChildren;
  const indent = Math.min(row.depth + Number(paging && !alone), 3) * STEP;
  return (
    <div
      ref={element}
      className="sidebar-tree-item"
      data-row={paging ? undefined : row.thread.id}
      data-alone={alone || undefined}
      data-parent={onToggle ? true : undefined}
      data-subagents-start={(!paging && row.subagentsStart) || undefined}
    >
      {children}
      {onToggle ? (
        <button
          className="sidebar-tree-toggle no-drag"
          style={{ top: size.title - 12 }}
          aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.thread.title}`}
          aria-expanded={row.expanded}
          onClick={onToggle}
        >
          <ChevronDown size={14} className={row.expanded ? "work-chevron rotate-180" : "work-chevron"} />
        </button>
      ) : null}
      <svg aria-hidden className="sidebar-tree-lines" style={{ left: -indent }} width={MARK_X + 16 + indent} height={size.height}>
        <path
          d={`${(paging ? threadPageBranchPath : threadBranchPath)(row, { markX: MARK_X, step: STEP, endInset: marked ? END_INSET : END_INSET - LEAD, mid: size.mid, height: size.height + 2 })}${through ? ` M${MARK_X + (Math.min(row.depth + 1, 3) - 1) * STEP} 0V${size.height + 2}` : ""}`}
        />
      </svg>
    </div>
  );
}
