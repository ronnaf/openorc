import type { Block } from "@openorc/client";
import { placeOf, rewindUnavailable, type RewindPreview, type ThreadSummary } from "@openorc/protocol";
import { createContext, useContext, useMemo, useState, type ReactNode, type RefObject } from "react";
import { useRpc, useRpcMutation } from "../lib/client";
import { Counts } from "./ChangeCard";
import type { ComposerHandle } from "./Composer";
import { RotateCcw } from "./icons";
import { Button, Dialog, IconButton, Select, TextButton } from "./ui";

export type RewindRestore = "all" | "conversation" | "files";
type Marker = NonNullable<ThreadSummary["rewinds"]>[number];

export const REWIND_WARNING =
  "These files go back to how they were before this message. Your current versions are saved in Checkpoints. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.";
const SWITCH_TIPS = {
  rewound: "Brings back the messages this rewind took out. Your files stay as they are. To get them back, restore them from Checkpoints.",
  original: "Brings back the conversation from after this rewind. Your files stay as they are. To get them back, restore them from Checkpoints.",
};
const SWITCH_BUSY = "Wait for Claude to finish before switching back.";
const RESTORE_OPTIONS: { value: RewindRestore; label: string; files: boolean }[] = [
  { value: "all", label: "Files and conversation", files: true },
  { value: "conversation", label: "Conversation only", files: false },
  { value: "files", label: "Files only", files: true },
];
const NO_MARKERS: readonly Marker[] = [];

/** What a conversation's transcript can do about rewinds: start one from a message, and switch the latest back. */
interface RewindScope {
  /** Only the conversation's own messages, never those of the conversation it was forked from. */
  canRewind(runId: string | undefined): boolean;
  rewind(messageId: string): void;
  markers: readonly Marker[];
  idle: boolean;
  switchBranch(rewindId: string): void;
}

const ConversationRewind = createContext<RewindScope | null>(null);

/**
 * Rewind for a local Claude conversation: a running turn is stopped first, its queued messages held, and the dialog
 * opens once Claude is idle. Rewinding puts the message and the queued ones into the composer. Other agents and cloud
 * conversations provide nothing, so their messages show no rewind.
 */
export function RewindProvider({ thread, composer, children }: { thread: ThreadSummary | null; composer: RefObject<ComposerHandle | null>; children: ReactNode }) {
  const enabled = Boolean(thread && !rewindUnavailable(thread.agent) && !placeOf(thread).elsewhere);
  const runs = useRpc("runs.listForThread", { threadId: thread?.id ?? "" }, { enabled });
  const { mutate: holdQueue } = useRpcMutation("threads.rewindHold");
  const { mutate: interrupt } = useRpcMutation("runs.interrupt");
  const { mutate: switchBranch } = useRpcMutation("threads.rewindSwitch");
  const [target, setTarget] = useState<string | null>(null);
  const idle = thread?.activity === "idle";
  const own = useMemo(() => new Set((runs.data ?? []).filter((run) => run.threadId === thread?.id).map((run) => run.id)), [runs.data, thread?.id]);
  const scope = useMemo((): RewindScope | null => {
    if (!enabled || !thread) return null;
    return {
      canRewind: (runId) => Boolean(runId && own.has(runId)),
      rewind: (messageId) => {
        setTarget(messageId);
        holdQueue({ id: thread.id, hold: true });
        if (!idle && thread.liveRunId) interrupt({ runId: thread.liveRunId });
      },
      markers: thread.rewinds ?? NO_MARKERS,
      idle,
      switchBranch: (rewindId) => switchBranch({ id: thread.id, rewindId }),
    };
  }, [enabled, thread, own, idle, holdQueue, interrupt, switchBranch]);
  const close = () => {
    if (thread) holdQueue({ id: thread.id, hold: false });
    setTarget(null);
  };
  return (
    <ConversationRewind.Provider value={scope}>
      {children}
      {thread && scope && target && idle ? (
        <RewindDialogLoader
          threadId={thread.id}
          messageId={target}
          onCancel={close}
          onDone={(draft) => {
            if (draft) composer.current?.append(draft.text, draft.attachments);
            setTarget(null);
          }}
        />
      ) : null}
    </ConversationRewind.Provider>
  );
}

function RewindDialogLoader({
  threadId,
  messageId,
  onCancel,
  onDone,
}: {
  threadId: string;
  messageId: string;
  onCancel: () => void;
  onDone: (draft: { text: string; attachments: string[] } | null) => void;
}) {
  const preview = useRpc("threads.rewindPreview", { id: threadId, messageId }, { staleTime: 0 });
  const rewind = useRpcMutation("threads.rewind");
  return (
    <RewindDialog
      preview={preview.data ?? null}
      loadError={preview.error?.message ?? null}
      pending={rewind.isPending}
      error={rewind.error?.message ?? null}
      onCancel={onCancel}
      onRewind={(restore) => rewind.mutate({ id: threadId, messageId, restore }, { onSuccess: (result) => onDone(result.draft) })}
    />
  );
}

/** "Rewind to this message?": what to restore, what changes, what stops, and what a rewind can't take back. */
export function RewindDialog({
  preview,
  loadError,
  pending,
  error,
  onCancel,
  onRewind,
}: {
  preview: RewindPreview | null;
  loadError: string | null;
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onRewind: (restore: RewindRestore) => void;
}) {
  const [chosen, setChosen] = useState<RewindRestore | null>(null);
  const blocked = preview?.filesBlocked ?? null;
  const restore = chosen ?? (blocked ? "conversation" : "all");
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onCancel()} title="Rewind to this message?" width={520}>
      {preview ? <blockquote className="message-quote mb-3 max-h-32 overflow-y-auto whitespace-pre-wrap text-sm text-ink-2">{preview.message.text}</blockquote> : null}
      <label className="grid gap-1 mb-3">
        <span className="text-sm text-ink-3">Restore</span>
        <Select value={restore} onChange={(event) => setChosen(event.target.value as RewindRestore)} disabled={pending || !preview}>
          {RESTORE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value} disabled={option.files && Boolean(blocked)}>
              {option.label}
            </option>
          ))}
        </Select>
        {blocked ? <span className="text-xs text-ink-3">{blocked}</span> : null}
      </label>
      {preview && restore !== "conversation" && preview.files.length ? (
        <ul className="mb-3 max-h-48 overflow-y-auto rounded-lg bg-surface-2 py-1" aria-label="Files">
          {preview.files.map((file) => (
            <li key={file.path} className="flex items-center gap-3 px-3 h-7 text-sm">
              <Counts added={file.added} removed={file.removed} />
              <span className="font-mono truncate text-ink" data-tip={file.path}>
                {file.path}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {preview?.commands.map((command) => (
        <p key={command.id} className="text-sm text-ink-2 mb-2">
          This stops <code>{command.description}</code>, which Claude started.
        </p>
      ))}
      <p className="text-sm text-ink-3 mb-4">{REWIND_WARNING}</p>
      {loadError || error ? (
        <p role="alert" className="text-sm text-bad mb-3 break-words">
          {error ?? loadError}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" disabled={pending || !preview} onClick={() => onRewind(restore)}>
          Rewind
        </Button>
      </div>
    </Dialog>
  );
}

/** The message's own Rewind, beside copy and fork, when its conversation can rewind to it. */
export function RewindButton({ id, runId }: { id: string | undefined; runId: string | undefined }) {
  const scope = useContext(ConversationRewind);
  if (!scope || !id || !scope.canRewind(runId)) return null;
  return (
    <IconButton size="md" onClick={() => scope.rewind(id)} data-tip="Rewind to this message" aria-label="Rewind" className="message-action">
      <RotateCcw size={16} />
    </IconButton>
  );
}

/** Where the conversation was rewound. Only the latest rewind can switch back, and only while Claude is idle. */
export function RewindMarker({ marker }: { marker: Marker }) {
  const scope = useContext(ConversationRewind);
  const idle = scope?.idle ?? false;
  return (
    <div role="note" className="flex items-center gap-3 my-4 text-sm text-ink-3 before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">
      <span>
        Rewound here
        {marker.undoable && scope ? (
          <>
            {" · "}
            <span data-tip={idle ? SWITCH_TIPS[marker.branch] : SWITCH_BUSY}>
              <TextButton underline disabled={!idle} onClick={() => scope.switchBranch(marker.id)}>
                {marker.branch === "rewound" ? "Undo rewind" : "Redo rewind"}
              </TextButton>
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/**
 * The rewind markers among a conversation's turns: one at the top leads them, and one after a run follows that run's
 * last loaded turn, after the turn's own footer. Without markers the turns keep their footer as it was.
 */
export function useRewindMarkers(turns: readonly { blocks: Block[] }[], trailing: ((blocks: Block[]) => ReactNode) | undefined) {
  const markers = useContext(ConversationRewind)?.markers ?? NO_MARKERS;
  const anchors = markerAnchors(turns, markers);
  const placed = useMemo(() => {
    const byBlock = new Map<string, Marker[]>();
    for (const [index, blockId] of (JSON.parse(anchors) as (string | null)[]).entries()) if (blockId) byBlock.set(blockId, [...(byBlock.get(blockId) ?? []), markers[index]!]);
    return byBlock;
  }, [anchors, markers]);
  const withMarkers = useMemo(() => {
    if (!placed.size) return trailing;
    return (blocks: Block[]) => {
      const footer = trailing?.(blocks);
      const here = placed.get(blocks.at(-1)?.id ?? "");
      if (!here) return footer;
      return (
        <>
          {footer}
          {here.map((marker) => (
            <RewindMarker key={marker.id} marker={marker} />
          ))}
        </>
      );
    };
  }, [placed, trailing]);
  const top = markers.filter((marker) => marker.afterRunId === null).map((marker) => <RewindMarker key={marker.id} marker={marker} />);
  return { top, trailing: withMarkers };
}

/** Each marker's anchor, the last block of the last loaded turn of its run, as text so turns that stream keep it equal. */
function markerAnchors(turns: readonly { blocks: Block[] }[], markers: readonly Marker[]): string {
  return JSON.stringify(
    markers.map((marker) => {
      const turn = marker.afterRunId ? turns.findLast((each) => each.blocks.some((block) => block.runId === marker.afterRunId)) : undefined;
      return turn?.blocks.at(-1)?.id ?? null;
    }),
  );
}
