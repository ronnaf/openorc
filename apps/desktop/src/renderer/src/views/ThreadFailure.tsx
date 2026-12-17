import { FailureNotice, type Failure } from "../components/ErrorBoundary";
import { X } from "../components/icons";
import { ThreadTabs } from "../components/ThreadTabs";
import { TopBar } from "../components/TopBar";
import { IconButton, Tooltip } from "../components/ui";

/**
 * A thread that could not be shown keeps its pane's header, with the work column's tabs or Close pane, so a thread
 * that fails every time it opens can still be closed.
 */
export function ThreadFailure({ failure, first, last, onClose }: { failure: Failure; first: boolean; last: boolean; onClose?: () => void }) {
  const close = onClose ? (
    <Tooltip label="Close pane">
      <IconButton aria-label="Close pane" onClick={onClose}>
        <X size={16} />
      </IconButton>
    </Tooltip>
  ) : null;
  return (
    <main className="workspace-main well flex-1 min-w-0 flex flex-col">
      <TopBar windowDragSurface tabs={first} inSplit={!first} rightmost={last} actions={close}>
        {first ? <ThreadTabs /> : <span />}
      </TopBar>
      <div className="flex-1 min-h-0">
        <FailureNotice title="Could not show this thread" failure={failure} />
      </div>
    </main>
  );
}
