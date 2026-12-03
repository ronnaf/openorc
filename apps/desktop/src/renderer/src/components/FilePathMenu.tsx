import { ContextMenu } from "@base-ui/react/context-menu";
import type { ReactElement, ReactNode } from "react";
import { CoversPreview } from "../lib/browser-preview";
import { revealLabel } from "../lib/this-computer";
import { floatingGround } from "../lib/use-anchor-ground";
import { menuItem, menuPopup, menuSeparator } from "./menu";

/** A path as it is written from `base`, the folder a conversation works in; null for one outside it. */
export function pathWithin(path: string, base: string | undefined): string | null {
  const root = base?.replace(/[\\/]+$/, "");
  if (!root || !path.startsWith(root) || !/[\\/]/.test(path.charAt(root.length))) return null;
  return path.slice(root.length + 1) || null;
}

/** A path a folder on this computer can be opened at, as against one written from an unknown folder. */
const isAbsolute = (path: string) => /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);

/**
 * What a file's link offers on a right-click: the way it opens, its folder, and its path to copy, whole or from the
 * conversation's folder, with the line the link names. `render` is the link itself.
 */
export function FilePathMenu({
  render,
  children,
  path,
  line,
  basePath,
  view,
}: {
  render: ReactElement;
  children: ReactNode;
  path: string;
  line?: number | undefined;
  basePath?: string | undefined;
  /** How a click opens the file, where it opens in the app. */
  view?: { label: string; open: () => void } | undefined;
}) {
  const at = line ? `:${line}` : "";
  const within = pathWithin(path, basePath);
  const copy = (text: string) => () => void navigator.clipboard.writeText(text);
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger render={render}>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <CoversPreview />
        <ContextMenu.Positioner className="z-50" collisionPadding={8}>
          <ContextMenu.Popup ref={floatingGround} className={menuPopup}>
            {view ? (
              <ContextMenu.Item className={menuItem} onClick={view.open}>
                {view.label}
              </ContextMenu.Item>
            ) : null}
            {isAbsolute(path) ? (
              <ContextMenu.Item className={menuItem} onClick={() => window.openorc.revealFile(path)}>
                {revealLabel()}
              </ContextMenu.Item>
            ) : null}
            {view || isAbsolute(path) ? <ContextMenu.Separator className={menuSeparator} /> : null}
            <ContextMenu.Item className={menuItem} onClick={copy(path + at)}>
              Copy path
            </ContextMenu.Item>
            {within ? (
              <ContextMenu.Item className={menuItem} onClick={copy(within + at)}>
                Copy relative path
              </ContextMenu.Item>
            ) : null}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
