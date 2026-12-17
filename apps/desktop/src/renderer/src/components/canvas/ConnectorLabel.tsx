import { useLayoutEffect, useRef, useState } from "react";
import { connectorGeometry, connectorStyle, wordsPatch, type Point } from "@openorc/canvas";
import { edit } from "../../lib/canvas/commands";
import { useCamera, useCanvasView } from "../../lib/canvas/view";

/** A connector's label, typed in place at the middle of its line. Enter or leaving the field keeps it; emptied, the label goes. */
export function ConnectorLabelEditor({ id, onDone }: { id: string; onDone: () => void }) {
  const view = useCanvasView();
  const camera = useCamera(view);
  const node = view.store.get(id);
  const [text, setText] = useState(node?.text ?? "");
  const [at, setAt] = useState<Point | null>(null);
  // Escape ends it without writing, and the field going away then must not write either.
  const ended = useRef(false);
  useLayoutEffect(() => {
    const geometry = node?.connector ? connectorGeometry(node.connector, view.worldRect, connectorStyle(node).strokeWidth) : null;
    setAt(geometry ? view.toScreen({ ...geometry.middle, width: 0, height: 0 }) : null);
  }, [view, node, camera]);
  if (!node || !at) return null;
  const save = () => {
    if (ended.current) return;
    ended.current = true;
    onDone();
    const next = text.trim();
    if (next !== (node.text ?? "")) edit(view, [{ op: "patch", id, patch: wordsPatch(node, next || null) }]);
  };
  return (
    <input
      autoFocus
      aria-label="Connector label"
      className="canvas-label-field"
      style={{ left: at.x, top: at.y }}
      value={text}
      maxLength={200}
      onChange={(event) => setText(event.target.value)}
      onBlur={save}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key !== "Escape") return;
        ended.current = true;
        onDone();
      }}
    />
  );
}
