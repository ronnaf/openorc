import { toHtml } from "@openorc/canvas";
import { canvasLinkMarkdown } from "@openorc/protocol";
import { addComposerQuote, threadQuotesKey } from "../composer-quotes";
import { core } from "../rpc";
import { selectedRoots } from "./commands";
import type { CanvasView } from "./view";

/** The selection as links to its layers, each named as on the canvas: what a message carries so the agent knows which are meant. */
export function selectionLinks(view: CanvasView): string {
  return selectedRoots(view)
    .map((id) => canvasLinkMarkdown(view.store.get(id)?.name ?? "", view.live.canvasId, id))
    .join(" ");
}

/** Adds the selection to the thread's message, as links to its layers. */
export function addSelectionToMessage(view: CanvasView, threadId: string): void {
  addComposerQuote(threadQuotesKey(threadId), selectionLinks(view));
}

/** The selection's code, as HTML a project can use. */
export function copySelectionHtml(view: CanvasView): Promise<void> {
  return navigator.clipboard.writeText(toHtml(view.store, selectedRoots(view), { pretty: true }));
}

/**
 * The selection as an image, with nothing else from the canvas in it. The clipboard is written at once with the image
 * to come, so the copy belongs to the click that asked for it.
 */
export function copySelectionPng(view: CanvasView): Promise<void> {
  const png = core.call("canvas.png", { canvasId: view.live.canvasId, ids: selectedRoots(view) }).then(({ data }) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  });
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
