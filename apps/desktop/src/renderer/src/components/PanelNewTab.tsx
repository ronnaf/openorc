import { useId } from "react";
import { hostedPanelControl, pageHost } from "@openorc/client";
import { Globe } from "./icons";
import { groupLabel, groupTools, panelTools, sharedTool, tabsFor, toolDetail, type PanelContext, type ToolDetail } from "./panel-tools";
import type { PanelTab } from "../lib/layout";
import { useToolFacts } from "../lib/panel-tool-facts";
import { useHostedCapabilities } from "../hooks/useHostedCapabilities";
import { HostedControlReason } from "./HostedControlReason";

/**
 * One tool's row: its glyph and name, then what it holds at the row's end in the third ink, a dot before what runs. A
 * tool a cloud thread's server holds back stays, disabled, with its reason on demand.
 */
function ToolRow({ tool, detail, reason, onOpen }: { tool: PanelTab; detail: ToolDetail | null; reason: string | null; onOpen: () => void }) {
  const { icon: Icon, label } = panelTools[tool];
  if (reason)
    return (
      <HostedControlReason label={label} reason={reason}>
        <button className="panel-tool-shortcut w-full disabled:text-ink-4! disabled:pointer-events-none" disabled>
          <Icon size={18} />
          <span>{label}</span>
        </button>
      </HostedControlReason>
    );
  return (
    <button className="panel-tool-shortcut w-full" onClick={onOpen}>
      <Icon size={18} />
      <span className="min-w-0 truncate">{label}</span>
      {detail ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-sm text-ink-3 tabular">
          {detail.running ? <span className="size-1.5 rounded-full bg-ok" /> : null}
          {detail.text}
        </span>
      ) : null}
    </button>
  );
}

/**
 * A blank tab's page: the tools this context offers in their groups, then the pages visited lately. Each row's glyph is
 * 18px, a size over its name and in the name's own ink, as the sidebar's screens are.
 */
export function PanelNewTab({ context, onTool, onNavigate, recentUrls }: { context: PanelContext; onTool: (tool: PanelTab) => void; onNavigate: (url: string) => void; recentUrls: string[] }) {
  const id = useId();
  const availability = useHostedCapabilities(context.kind === "thread" ? context.thread : null);
  const tools = tabsFor(context);
  const facts = useToolFacts(context, tools);
  const row = (tool: PanelTab) => {
    const control = sharedTool(tool) ? hostedPanelControl(tool) : null;
    return <ToolRow key={tool} tool={tool} detail={toolDetail(tool, facts)} reason={control ? availability.reason(control) : null} onOpen={() => onTool(tool)} />;
  };
  return (
    <div className="panel-new-tab">
      <div className="panel-new-tab-columns">
        {groupTools(tools).map(({ group, tools }) => (
          <section key={group} aria-labelledby={`${id}-${group}`}>
            <h2 id={`${id}-${group}`}>{groupLabel(group, context)}</h2>
            {tools.map(row)}
          </section>
        ))}
      </div>
      {recentUrls.length > 0 ? (
        <section className="panel-new-tab-recent" aria-labelledby={`${id}-recent`}>
          <h2 id={`${id}-recent`}>Recent pages</h2>
          <div className="panel-new-tab-columns">
            {recentUrls.map((url) => (
              <button key={url} className="panel-recent-page" data-tip={url} onClick={() => onNavigate(url)}>
                <Globe size={18} />
                <span>{pageHost(url)}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
