import { useMemo, useRef, useState } from "react";
import { boardSlots, type BoardSlot } from "./task-board";
import type { ProjectBoard } from "./task-board-union";
import { useTaskOnlineMutation, type TaskOnlineScope } from "./task-online-query";

/** A board as last asked for: `saved` is the revision its save made, none while the save is on its way. */
type AskedBoard = { slots: BoardSlot[]; saved: number | null };

const NONE: ReadonlyMap<string, AskedBoard> = new Map();
const QUIET = { saving: false, error: null as Error | null, lost: false };

/**
 * An organization's boards and their saves. A board is saved whole from the revision it stands at, so saves go out one
 * at a time, each from the revision the one before it made on that board, and a board shows as last asked for until
 * the board read holds it. A change made before the last one is answered, as a stage picked straight after a rename
 * is, then builds on that one instead of on the board last read, and is not taken for another person's.
 *
 * `read` is the boards as read. `save` takes the boards a change reaches, each as it should stand. A save another
 * person's overtook stops there, with what waited behind it, and the boards show as read again (`lost`).
 */
export function useSharedBoardSaves(scope: TaskOnlineScope | null, read: readonly ProjectBoard[]) {
  const mutation = useTaskOnlineMutation(scope, "tasks.online.saveBoard");
  const [asked, setAsked] = useState(NONE);
  const [state, setState] = useState(QUIET);
  /** The newest of each board asked for and not yet sent. */
  const waiting = useRef(new Map<string, ProjectBoard>());
  const sending = useRef(false);
  const boards = useMemo(
    () =>
      read.map((board) => {
        const ahead = asked.get(board.projectId);
        return ahead && (ahead.saved === null || (board.revision ?? 0) < ahead.saved) ? { ...board, slots: ahead.slots, revision: ahead.saved ?? board.revision } : board;
      }),
    [read, asked],
  );
  const send = async (spaceId: string) => {
    sending.current = true;
    setState({ ...QUIET, saving: true });
    /** The revision each board's last save here made, which its next one starts from. */
    const made = new Map<string, number>();
    const stop = (ended: Partial<typeof QUIET>) => {
      waiting.current.clear();
      setAsked(NONE);
      setState({ ...QUIET, ...ended });
    };
    try {
      for (let [next] = waiting.current.values(); next; [next] = waiting.current.values()) {
        const { projectId, slots } = next;
        waiting.current.delete(projectId);
        const result = await mutation.mutateAsync({ spaceId, projectId, requestId: crypto.randomUUID(), ifRevision: made.get(projectId) ?? next.revision ?? 0, columns: slots });
        if (result.state === "conflict") return stop({ lost: true });
        made.set(projectId, result.revision);
        // The board as the server keeps it, with the ids it gave new columns, unless a newer one of it waits.
        if (!waiting.current.has(projectId)) setAsked((current) => new Map(current).set(projectId, { slots: boardSlots(result.columns), saved: result.revision }));
      }
      setState(QUIET);
    } catch (error) {
      stop({ error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      sending.current = false;
    }
  };
  const save = (changed: readonly ProjectBoard[]) => {
    if (!scope || changed.length === 0) return;
    for (const board of changed) waiting.current.set(board.projectId, board);
    setAsked((current) => new Map([...current, ...changed.map((board) => [board.projectId, { slots: board.slots, saved: null }] as const)]));
    setState((current) => ({ ...current, error: null, lost: false }));
    if (!sending.current) void send(scope.spaceId);
  };
  return { boards, save, ...state };
}
