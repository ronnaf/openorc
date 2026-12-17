import { useEffect, useRef, useState, type RefObject } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { useQuery } from "@tanstack/react-query";
import { familiesIn, fontOps, fontStack } from "@openorc/canvas";
import type { CanvasFontFamily } from "@openorc/protocol";
import { edit } from "../../lib/canvas/commands";
import { drawPreview } from "../../lib/canvas/fonts";
import { useCanvasView } from "../../lib/canvas/view";
import { CoversPreview } from "../../lib/browser-preview";
import { cn } from "../../lib/cn";
import { core } from "../../lib/rpc";
import { Check, ChevronDown } from "../icons";
import { growOffset, menuGrowPopup, menuItem } from "../menu";

/** How many families the list holds at once, most used first. Typing finds any of the rest. */
const LISTED = 60;

const sameFamily = (a: CanvasFontFamily, b: CanvasFontFamily) => a.family === b.family;

/** Whether an element has come into view, so what it shows is fetched only once someone could see it. */
function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || seen) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen];
}

/** A family's name, drawn in its own typeface once it scrolls into view. */
function FontName({ family }: { family: string }) {
  const [ref, seen] = useSeen<HTMLSpanElement>();
  const preview = useQuery({ queryKey: ["canvas-font-preview", family], queryFn: () => drawPreview(family), enabled: seen, staleTime: Infinity, gcTime: Infinity, retry: false });
  return (
    <span ref={ref} className="canvas-font-name" style={preview.data ? { fontFamily: `"${preview.data}", var(--font-sans)` } : undefined}>
      {family}
    </span>
  );
}

/** The typeface of the selected boxes and the text in them, chosen from every Google Fonts family. */
export function FontPicker({ ids }: { ids: readonly string[] }) {
  const view = useCanvasView();
  const catalog = useQuery({ queryKey: ["canvas-fonts"], queryFn: () => core.call("canvas.fonts", {}), staleTime: Infinity, gcTime: Infinity });
  const families = catalog.data ?? [];
  const used = familiesIn(view.store, ids);
  const name = used.length === 1 ? used[0]! : "Mixed";
  const current = families.find((font) => font.family.toLowerCase() === name.toLowerCase()) ?? null;
  return (
    <Combobox.Root
      items={families}
      value={current}
      itemToStringLabel={(font: CanvasFontFamily) => font.family}
      isItemEqualToValue={sameFamily}
      onValueChange={(font) => {
        if (font) edit(view, fontOps(view.store, ids, fontStack(font.family, font.category)));
      }}
      limit={LISTED}
      autoHighlight
    >
      <Combobox.Trigger aria-label={`Font: ${name}`} className="canvas-font-trigger hover-step">
        <span className="truncate">{name}</span>
        <Combobox.Icon className="flex shrink-0 text-ink-4">
          <ChevronDown size={13} />
        </Combobox.Icon>
      </Combobox.Trigger>
      <Combobox.Portal>
        <CoversPreview />
        <Combobox.Positioner sideOffset={growOffset} align="start" collisionPadding={8}>
          <Combobox.Popup aria-label="Fonts" className={cn(menuGrowPopup, "canvas-font-popup")} data-ground="plane">
            <Combobox.Input placeholder="Find a font" className="menu-filter native-field" />
            <Combobox.Empty>
              <p className="menu-empty">{catalog.isPending ? "Loading fonts…" : "No font matches."}</p>
            </Combobox.Empty>
            <Combobox.List className="canvas-font-list">
              {(font: CanvasFontFamily) => (
                <Combobox.Item key={font.family} value={font} className={menuItem}>
                  <FontName family={font.family} />
                  <Combobox.ItemIndicator className="flex text-ink">
                    <Check size={14} />
                  </Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
