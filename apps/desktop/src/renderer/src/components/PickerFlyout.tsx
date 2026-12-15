import { Popover } from "@base-ui/react/popover";
import type { ReactNode, RefObject } from "react";
import { CoversPreview } from "../lib/browser-preview";
import { floatingGround } from "../lib/use-anchor-ground";

export function PickerFlyout({
  boundary,
  align,
  title,
  groupLabel,
  selected,
  onClose,
  children,
}: {
  boundary: Element | undefined;
  align: "start" | "end";
  title: string;
  groupLabel: string;
  selected?: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Popover.Portal>
      <CoversPreview />
      <Popover.Positioner
        className="z-50"
        side="right"
        align={align}
        sideOffset={12}
        alignOffset={-6}
        collisionBoundary={boundary}
        collisionPadding={8}
        collisionAvoidance={{ side: "shift", align: "shift" }}
      >
        <Popover.Popup
          ref={floatingGround}
          className="picker-compact picker-flyout"
          initialFocus={selected}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              onClose();
              return;
            }
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
            const i = rows.findIndex((row) => row === event.target);
            rows[(i + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
          }}
        >
          <Popover.Title className="sr-only">{title}</Popover.Title>
          <div className="model-picker-results" role="group" aria-label={groupLabel}>
            {children}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
}
