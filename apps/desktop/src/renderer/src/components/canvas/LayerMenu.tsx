import { ContextMenu } from "@base-ui/react/context-menu";
import { useState, type ReactNode } from "react";
import type { Point, Rect } from "@openorc/canvas";
import { CoversPreview } from "../../lib/browser-preview";
import { duplicate, layerRect, removeSelection, restackSelection, unionOf } from "../../lib/canvas/commands";
import { layerAt, pickLayer } from "../../lib/canvas/gestures";
import { addSelectionToMessage, copySelectionHtml, copySelectionPng, selectionLinks } from "../../lib/canvas/share";
import { useCanvasView, type CanvasView } from "../../lib/canvas/view";
import { floatingGround } from "../../lib/use-anchor-ground";
import { menuItem, menuItemDanger, menuPopup, menuSeparator } from "../menu";

/**
 * Whether a right click opens the menu: over a layer, which it selects unless the selection holds it already. Over
 * empty canvas nothing opens. From the keyboard, it opens for the selection.
 */
function opensOn(view: CanvasView, event: Event | undefined): boolean {
  if (!(event instanceof MouseEvent) || !event.isTrusted) return view.selection.length > 0;
  const hit = layerAt(view, event.clientX, event.clientY);
  const picked = hit ? pickLayer(view, hit, "click") : null;
  if (!picked) return false;
  if (!view.selection.includes(picked)) view.select([picked]);
  return true;
}

/** Where the keyboard opens the menu: the middle of the selection, kept within the canvas. */
function selectionPoint(view: CanvasView): Point | null {
  const bounds = unionOf(view.selection.map((id) => layerRect(view, id)).filter((rect): rect is Rect => rect !== null));
  if (!bounds || !view.viewport) return null;
  const box = view.viewport.getBoundingClientRect();
  const screen = view.toScreen(bounds);
  const within = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  return { x: within(box.left + screen.x + screen.width / 2, box.left, box.right), y: within(box.top + screen.y + screen.height / 2, box.top, box.bottom) };
}

/**
 * What a right click on a layer offers for it, or for the selection it is part of: to the thread's message, onto the
 * clipboard as links, code or an image, and copied, restacked or removed.
 */
export function LayerMenu({ threadId, onProblem, children }: { threadId: string | null; onProblem: (message: string | null) => void; children: ReactNode }) {
  const view = useCanvasView();
  const [open, setOpen] = useState(false);
  const copy = (write: () => Promise<void>) => () => {
    onProblem(null);
    write().catch(() => onProblem("The selection couldn't be copied."));
  };
  return (
    <ContextMenu.Root open={open} onOpenChange={(next, details) => setOpen(next && opensOn(view, details.event))}>
      <ContextMenu.Trigger
        className="contents"
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          const at = selectionPoint(view);
          if (!at) return;
          event.preventDefault();
          event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }));
        }}
      >
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <CoversPreview />
        <ContextMenu.Positioner collisionPadding={8} className="z-40">
          <ContextMenu.Popup ref={floatingGround} className={menuPopup} finalFocus={() => view.viewport}>
            {threadId ? (
              <ContextMenu.Item className={menuItem} onClick={() => addSelectionToMessage(view, threadId)}>
                Add to message
              </ContextMenu.Item>
            ) : null}
            <ContextMenu.Item className={menuItem} onClick={copy(() => navigator.clipboard.writeText(selectionLinks(view)))}>
              Copy link
            </ContextMenu.Item>
            <ContextMenu.Separator className={menuSeparator} />
            <ContextMenu.Item className={menuItem} onClick={copy(() => copySelectionHtml(view))}>
              Copy as HTML
            </ContextMenu.Item>
            <ContextMenu.Item className={menuItem} onClick={copy(() => copySelectionPng(view))}>
              Copy as PNG
            </ContextMenu.Item>
            <ContextMenu.Separator className={menuSeparator} />
            <ContextMenu.Item className={menuItem} onClick={() => duplicate(view)}>
              Duplicate
            </ContextMenu.Item>
            <ContextMenu.Item className={menuItem} onClick={() => restackSelection(view, "front")}>
              Bring to front
            </ContextMenu.Item>
            <ContextMenu.Item className={menuItem} onClick={() => restackSelection(view, "back")}>
              Send to back
            </ContextMenu.Item>
            <ContextMenu.Separator className={menuSeparator} />
            <ContextMenu.Item className={menuItemDanger} onClick={() => removeSelection(view)}>
              Delete
            </ContextMenu.Item>
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
