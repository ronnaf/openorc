import { REDO_COMMAND, UNDO_COMMAND } from "lexical";
import { focusedComposerEditor } from "../components/composer-editor/editor";
import { focusedCanvasHistory } from "./canvas/focus";

/**
 * Edit > Undo and Edit > Redo from the menu bar. In a composer they step its own history, and on a canvas the person's
 * edits to it, which the browser's commands cannot reach; anywhere else they are the browser's own, as a text field expects.
 */
export function installEditHistory(): void {
  window.openorc.onEditHistory((action) => {
    const editor = focusedComposerEditor();
    const canvas = editor ? null : focusedCanvasHistory();
    if (editor) editor.dispatchCommand(action === "undo" ? UNDO_COMMAND : REDO_COMMAND, undefined);
    else if (canvas) canvas(action);
    else document.execCommand(action);
  });
}
