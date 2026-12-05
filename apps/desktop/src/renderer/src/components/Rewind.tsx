import type { Block } from "@openorc/client";
import { placeOf, rewindUnavailable, type BackgroundCommand, type RewindPreview, type RpcParams, type ThreadSummary } from "@openorc/protocol";
import { createContext, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useRpc, useRpcMutation } from "../lib/client";
import { attachmentName } from "../lib/composer-attachments";
import { cn } from "../lib/cn";
import { Counts } from "./ChangeCard";
import type { ComposerHandle } from "./Composer";
import { RotateCcw } from "./icons";
import { Button, Dialog, IconButton, Select, TextButton } from "./ui";

type RewindRestore = RpcParams<"threads.rewind">["restore"];
type Marker = NonNullable<ThreadSummary["rewinds"]>[number];

export const REWIND_WARNING =
  "These files go back to how they were before this message. Your current versions are saved in Checkpoints. Commits stay in place. Pushes, pull requests and messages Claude sent aren't undone.";
const SWITCH_TIPS = {
  rewound: "Brings back the messages this rewind took out. Your files stay as they are. To get them back, restore them from Checkpoints.",
  original: "Brings back the conversation from after this rewind. Your files stay as they are. To get them back, restore them from Checkpoints.",
};
const SWITCH_BUSY = "Wait for Claude to finish before switching back.";
const LIST = new Intl.ListFormat("en", { type: "conjunction" });
const REWIND_BUSY = "Rewind is unavailable while Claude is working";
const REWIND_COMPACTED = "Claude compacted the conversation after this message, so it can't go back to it.";
/** What a rewind that leaves the files as they are says instead of the files warning. */
export const REWIND_CONFIRM = "Claude forgets this message and everything after it. Pushes, pull requests and messages Claude sent aren't undone.";
const RESTORE_OPTIONS: { value: RewindRestore; label: string }[] = [
  { value: "all", label: "Files and conversation" },
  { value: "conversation", label: "Conversation only" },
  { value: "files", label: "Files only" },
];
const NO_MARKERS: readonly Marker[] = [];

/** What a conversation's transcript can do about rewinds: start one from a message, and switch the latest back. */
interface RewindScope {
  /** Only messages to the conversation's own agent: never those of the conversation it was forked from, of an @-mentioned Orcling, or of an agent it had before. */
  canRewind(runId: string | undefined): boolean;
  /** Why the message's Rewind is off now, or null when it can be used. */
  unavailable(messageId: string): string | null;
  rewind(messageId: string): void;
  markers: readonly Marker[];
  idle: boolean;
  threadId: string;
  /** Commands Claude left running, which an undo or redo stops as a rewind does. */
  commands: readonly BackgroundCommand[];
}

const ConversationRewind = createContext<RewindScope | null>(null);

/**
 * Rewind for a local Claude conversation, while Claude is idle and only to messages its session can still go back to.
 * Rewinding puts the message, and any still queued, into the composer. Other agents and cloud conversations provide
 * nothing, so their messages show no rewind.
 */
export function RewindProvider({ thread, composer, children }: { thread: ThreadSummary | null; composer: RefObject<ComposerHandle | null>; children: ReactNode }) {
  const enabled = Boolean(thread && !rewindUnavailable(thread.agent) && !placeOf(thread).elsewhere);
  const runs = useRpc("runs.listForThread", { threadId: thread?.id ?? "" }, { enabled });
  const blocked = useRpc("threads.rewindBlocked", { id: thread?.id ?? "" }, { enabled });
  const [target, setTarget] = useState<string | null>(null);
  const idle = thread?.activity === "idle";
  // A turn closes the dialog for good, so it never opens again by itself when Claude is idle once more.
  if (target && !idle) setTarget(null);
  const own = useMemo(
    () => new Set((runs.data ?? []).filter((run) => run.threadId === thread?.id && run.agent === thread?.agent && (run.orclingId ?? null) === (thread?.orclingId ?? null)).map((run) => run.id)),
    [runs.data, thread?.id, thread?.agent, thread?.orclingId],
  );
  const compacted = useMemo(() => new Set(blocked.data?.messageIds ?? []), [blocked.data]);
  const scope = useMemo((): RewindScope | null => {
    if (!enabled || !thread) return null;
    return {
      canRewind: (runId) => Boolean(runId && own.has(runId)),
      unavailable: (messageId) => {
        if (!idle) return REWIND_BUSY;
        return compacted.has(messageId) ? REWIND_COMPACTED : null;
      },
      rewind: setTarget,
      markers: thread.rewinds ?? NO_MARKERS,
      idle,
      threadId: thread.id,
      commands: thread.backgroundCommands ?? [],
    };
  }, [enabled, thread, own, idle, compacted]);
  const close = () => setTarget(null);
  return (
    <ConversationRewind.Provider value={scope}>
      {children}
      {thread && scope && target ? (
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
  // One rewind per dialog, though the button is clicked twice before the first answers.
  const sending = useRef(false);
  return (
    <RewindDialog
      preview={preview.data ?? null}
      loadError={preview.error?.message ?? null}
      pending={rewind.isPending}
      error={rewind.error?.message ?? null}
      onCancel={onCancel}
      onRewind={(restore) => {
        if (sending.current) return;
        sending.current = true;
        // The promise answers though the dialog has gone by then, as `mutate`'s callbacks would not, so the draft still
        // lands. A failure shows through `rewind.error`.
        rewind
          .mutateAsync({ id: threadId, messageId, restore })
          .then((result) => onDone(result.draft))
          .catch(() => undefined)
          .finally(() => (sending.current = false));
      }}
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
  // With no files to put back, the dialog only confirms going back in the conversation.
  const confirmOnly = Boolean(preview && (preview.filesBlocked || !preview.files.length));
  const restore = confirmOnly ? "conversation" : (chosen ?? "all");
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onCancel()} title="Rewind to this message?" width={520}>
      {preview ? <RewindQuote message={preview.message} /> : null}
      {confirmOnly ? null : (
        <label className="grid gap-1 mb-3">
          <span className="text-sm text-ink-3">Restore</span>
          <Select value={restore} onChange={(event) => setChosen(event.target.value as RewindRestore)} disabled={pending || !preview}>
            {RESTORE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </label>
      )}
      {preview && restore !== "conversation" ? <RewindFiles files={preview.files} /> : null}
      {preview?.commands.map((command) => (
        <p key={command.id} className="text-sm text-ink-2 mb-2">
          This stops <code>{command.description}</code>, which Claude started.
        </p>
      ))}
      <RewindWarning restore={restore} filesBlocked={preview?.filesBlocked ?? null} />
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

/** The message a rewind goes back to, with its attachments by name, as one with only attachments has no text. */
function RewindQuote({ message }: { message: RewindPreview["message"] }) {
  return (
    <blockquote className="message-quote mb-3 max-h-32 overflow-y-auto whitespace-pre-wrap text-sm text-ink-2">
      {message.text}
      {message.attachments.length ? <span className={cn("block text-ink-3", message.text && "mt-1")}>Attached: {message.attachments.map(attachmentName).join(", ")}</span> : null}
    </blockquote>
  );
}

/** What the rewind can't take back, and why the files stay as they are when they can't go back. */
function RewindWarning({ restore, filesBlocked }: { restore: RewindRestore; filesBlocked: string | null }) {
  return (
    <div className="grid gap-2 mb-4 text-sm text-ink-3">
      <p>{restore === "conversation" ? REWIND_CONFIRM : REWIND_WARNING}</p>
      {filesBlocked ? <p>Your files stay as they are. {filesBlocked}</p> : null}
    </div>
  );
}

/** The files a rewind puts back, each with its line counts. */
function RewindFiles({ files }: { files: RewindPreview["files"] }) {
  if (!files.length) return null;
  return (
    <ul className="mb-3 max-h-48 overflow-y-auto rounded-lg bg-surface-2 py-1" aria-label="Files">
      {files.map((file) => (
        <li key={file.path} className="flex items-center gap-3 px-3 h-7 text-sm">
          <Counts added={file.added} removed={file.removed} />
          <span className="font-mono truncate text-ink" data-tip={file.path}>
            {file.path}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The message's own Rewind, beside copy and fork, when its conversation can rewind to it. */
export function RewindButton({ id, runId }: { id: string | undefined; runId: string | undefined }) {
  const scope = useContext(ConversationRewind);
  if (!scope || !id || !scope.canRewind(runId)) return null;
  const unavailable = scope.unavailable(id);
  // A disabled button takes no pointer, so its wrapper carries the tooltip that says why.
  return (
    <span className="inline-flex" data-tip={unavailable ?? "Rewind to this message"} data-tip-instant>
      <IconButton size="md" onClick={() => scope.rewind(id)} disabled={Boolean(unavailable)} aria-label="Rewind" className="message-action">
        <RotateCcw size={16} />
      </IconButton>
    </span>
  );
}

/** The newest rewind that took the whole conversation back, which shows above every turn. */
export const topRewind = (markers: readonly Marker[] | undefined) => markers?.findLast((marker) => marker.afterRunId === null);

/** A rewind that took the whole conversation back, above what is left of it, so it can still be undone. */
export function RewindAtTop() {
  const marker = topRewind(useContext(ConversationRewind)?.markers);
  return marker ? <RewindMarker marker={marker} /> : null;
}

/** Where the conversation was rewound. Only the latest rewind can switch back, and only while Claude is idle. */
export function RewindMarker({ marker }: { marker: Marker }) {
  const scope = useContext(ConversationRewind);
  const switchBranch = useRpcMutation("threads.rewindSwitch");
  const idle = scope?.idle ?? false;
  const stops = scope?.commands.length ? ` This stops ${LIST.format(scope.commands.map((command) => command.description))}, which Claude started.` : "";
  return (
    <div role="note" className="flex items-center gap-3 my-4 text-sm text-ink-3 before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">
      <span>
        Rewound here
        {marker.undoable && scope ? (
          <>
            {" · "}
            <span data-tip={idle ? SWITCH_TIPS[marker.branch] + stops : SWITCH_BUSY}>
              <TextButton
                underline
                disabled={!idle || switchBranch.isPending}
                onClick={() => switchBranch.mutate({ id: scope.threadId, rewindId: marker.id, to: marker.branch === "rewound" ? "original" : "rewound" })}
              >
                {marker.branch === "rewound" ? "Undo rewind" : "Redo rewind"}
              </TextButton>
            </span>
          </>
        ) : null}
        {switchBranch.error ? (
          <>
            {" · "}
            <span role="alert" className="text-bad">
              {switchBranch.error.message}
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/**
 * The rewind markers among a conversation's turns: one at the top leads them, and one after a run follows that run's
 * last loaded turn, below the turn's own end. Rewinds that land in the same place show as one line, the newest.
 * `after` takes a turn's own `blocks`, the array in `turns`.
 */
export function useRewindMarkers(turns: readonly { blocks: Block[] }[]) {
  const markers = useContext(ConversationRewind)?.markers ?? NO_MARKERS;
  const lastTurn = new Map<string, Block[]>();
  for (const turn of turns) for (const block of turn.blocks) if (block.runId) lastTurn.set(block.runId, turn.blocks);
  const placed = new Map<Block[], Marker>();
  for (const marker of markers) {
    const turn = marker.afterRunId ? lastTurn.get(marker.afterRunId) : undefined;
    if (turn) placed.set(turn, marker);
  }
  const after = (blocks: Block[]) => {
    const marker = placed.get(blocks);
    return marker ? <RewindMarker key={marker.id} marker={marker} /> : null;
  };
  return { top: <RewindAtTop />, after };
}
