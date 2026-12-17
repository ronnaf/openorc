import { Effect } from "./effects.js";
import { newId } from "./ids.js";
import type { CanvasOp } from "@openorc/protocol";
import type { Change, DocStore } from "./store.js";

/** One step of a window's own history: what it did, and what was selected when it did it. */
interface Step {
  effect: Effect;
  merge: string | null;
  at: number;
  selection: readonly string[];
}

/** What a history works through: the open canvas, its selection, and the edit path that sends ops on. */
export interface HistoryPorts {
  store: DocStore;
  selection(): readonly string[];
  /** Applies ops as this window's edit, sending them on, without recording them. */
  apply(ops: CanvasOp[]): Change;
}

/** Edits of the same kind within this window become one undo step, such as repeated nudges. */
export const MERGE_WINDOW_MS = 1000;
const MAX_STEPS = 500;

/**
 * A window's undo history for one canvas. Only the person's own edits are recorded; agents' edits and other windows'
 * never are. A step is taken back by the revert rule, so what others changed since stays. A step that would change
 * nothing now is dropped and the next one taken instead, so a press never does nothing while something can be undone.
 */
export class UndoHistory {
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  /** Merge keys of the gestures under way, which join edits however long apart they are. */
  private readonly gestures = new Set<string>();

  /** Records an edit. `merge` joins it with the step before when that used the same key within a moment, or while its gesture lasts. Clears redo. */
  record(change: Change, merge: string | undefined, selection: readonly string[], now = Date.now()): void {
    if (!change.ops.length) return;
    this.redoStack = [];
    const last = this.undoStack.at(-1);
    if (merge && last?.merge === merge && (this.gestures.has(merge) || now - last.at < MERGE_WINDOW_MS)) {
      last.effect.record(change);
      last.at = now;
      return;
    }
    this.undoStack.push({ effect: Effect.of(change), merge: merge ?? null, at: now, selection: [...selection] });
    if (this.undoStack.length > MAX_STEPS) this.undoStack.shift();
  }

  /** Starts a gesture such as a drag: edits made with the key it returns undo as one step until `endGesture`. */
  beginGesture(): string {
    const key = `gesture:${newId()}`;
    this.gestures.add(key);
    return key;
  }

  endGesture(key: string): void {
    this.gestures.delete(key);
  }

  /** Ends a gesture by taking back everything it did, as when Escape stops a drag. Leaves no undo or redo step behind. */
  cancelGesture(key: string, ports: HistoryPorts): void {
    this.gestures.delete(key);
    const last = this.undoStack.at(-1);
    if (last?.merge !== key) return;
    this.undoStack.pop();
    const ops = last.effect.revert(ports.store);
    if (ops.length) ports.apply(ops);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Takes back the latest step, and returns the selection it had, or null when nothing could be taken back. */
  undo(ports: HistoryPorts): readonly string[] | null {
    return this.step(this.undoStack, this.redoStack, ports);
  }

  redo(ports: HistoryPorts): readonly string[] | null {
    return this.step(this.redoStack, this.undoStack, ports);
  }

  private step(from: Step[], to: Step[], ports: HistoryPorts): readonly string[] | null {
    for (let entry = from.pop(); entry; entry = from.pop()) {
      const ops = entry.effect.revert(ports.store);
      if (!ops.length) continue;
      const selection = [...ports.selection()];
      const change = ports.apply(ops);
      to.push({ effect: Effect.of(change), merge: null, at: 0, selection });
      return entry.selection;
    }
    return null;
  }
}
