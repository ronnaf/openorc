import { useLayoutEffect, useRef } from "react";

/**
 * A box whose content changes on a press moves its edge to where the new content lands instead of jumping there.
 * Call `before()` as the press changes what the box holds; once the change has drawn, the box's height runs from where
 * it stood to its new one on the app's resize curve, clipping what it holds meanwhile. Reduced motion skips it.
 */
export function useGrow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const from = useRef<number | null>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    const start = from.current;
    from.current = null;
    if (!box || start === null) return;
    const end = box.getBoundingClientRect().height;
    const style = getComputedStyle(box);
    const duration = parseFloat(style.getPropertyValue("--duration-resize")) || 0;
    if (!duration || Math.abs(end - start) < 1) return;
    box.animate(
      [
        { height: `${start}px`, overflow: "clip" },
        { height: `${end}px`, overflow: "clip" },
      ],
      { duration, easing: style.getPropertyValue("--ease-out").trim() || "ease-out" },
    );
  });
  const before = () => {
    from.current = ref.current?.getBoundingClientRect().height ?? null;
  };
  return { ref, before };
}
