/** Undo and Redo of an open canvas editor, by its root element. Kept apart from the canvas code, which loads with the first canvas opened. */
const editors = new WeakMap<Element, (action: "undo" | "redo") => void>();

export function registerCanvasHistory(element: Element, step: (action: "undo" | "redo") => void): () => void {
  editors.set(element, step);
  return () => editors.delete(element);
}

/** The history of the canvas the keyboard is in, unless its focus is in a field of its own, such as a text being typed into. */
export function focusedCanvasHistory(): ((action: "undo" | "redo") => void) | null {
  const active = document.activeElement;
  const root = active?.closest("[data-canvas-editor]");
  if (!root || (active instanceof HTMLElement && (active.isContentEditable || active instanceof HTMLInputElement))) return null;
  return editors.get(root) ?? null;
}
