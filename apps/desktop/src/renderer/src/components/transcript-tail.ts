import { useEffect, useMemo, useRef, type RefObject } from "react";
import { prefersReducedMotion } from "../lib/motion";

/** Shows the newest turn, and remembers where so the scroll event this causes is not taken for the reader leaving. */
function scrollToTail(el: HTMLElement, lastScrollTop: RefObject<number>) {
  el.scrollTop = el.scrollHeight;
  lastScrollTop.current = el.scrollTop;
}

/** How quickly a glide closes on the tail: each frame takes this share of what is left per millisecond, so it eases out. */
const GLIDE_MS = 45;

/**
 * Follows the newest turn. Growth while the reader is there, a message just sent or a reply coming in, glides the view
 * down to it, easing out, so the conversation moves as one motion instead of in jumps. Opening a conversation, a tail
 * further than a screen away, or reduced motion jumps instead. Each step remembers where it left the view, so its own
 * scrolling is never taken for the reader leaving; reading up stops it.
 *
 * The browser moves the view too: when something above it changes size, such as a turn folding its work as it ends, it
 * keeps what is in view in place. Seen between two steps, that move would read as the reader leaving. So a glide takes
 * the view where layout left it each time content changes, and while it runs the view is the glide's alone.
 */
export function useTail(parentRef: RefObject<HTMLElement | null>, pinned: RefObject<boolean>, lastScrollTop: RefObject<number>) {
  const frame = useRef(0);
  const tail = useMemo(() => {
    const settle = (el: HTMLElement | null) => {
      frame.current = 0;
      el?.style.removeProperty("overflow-anchor");
    };
    const stop = () => {
      cancelAnimationFrame(frame.current);
      settle(parentRef.current);
    };
    const jump = () => {
      stop();
      if (parentRef.current) scrollToTail(parentRef.current, lastScrollTop);
    };
    const glide = () => {
      const el = parentRef.current;
      if (!el) return;
      lastScrollTop.current = el.scrollTop;
      if (frame.current) return;
      if (prefersReducedMotion() || el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight) return jump();
      el.style.overflowAnchor = "none";
      let last = performance.now();
      const step = (now: number) => {
        const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
        if (!pinned.current || gap <= 0.5) {
          settle(el);
          if (pinned.current) scrollToTail(el, lastScrollTop);
          return;
        }
        el.scrollTop += Math.max(gap * (1 - Math.exp(-(now - last) / GLIDE_MS)), Math.min(gap, 1));
        lastScrollTop.current = el.scrollTop;
        last = now;
        frame.current = requestAnimationFrame(step);
      };
      frame.current = requestAnimationFrame(step);
    };
    return { glide, jump, stop };
  }, [parentRef, pinned, lastScrollTop]);
  useEffect(() => tail.stop, [tail]);
  return tail;
}

/**
 * A row that opens in place, such as a turn's steps. A menu or popover's trigger also says whether it is open, but it
 * names what pops up, and that is drawn over the conversation instead of in it.
 */
const ROW = "[aria-expanded]:not([aria-haspopup])";

/**
 * Hands the view to the reader and takes it back. Scrolling, wheeling, dragging or paging up lets go of the newest
 * turn, and arriving at the bottom again takes hold. Opening a row to read, such as a turn's steps, lets go too, so
 * the row stays where it was pressed instead of following the newest turn away; closing it takes hold again, unless
 * the reader has moved away since. A key that presses a row sends the same click, so it reads as the pointer does.
 * `moved` hears each scroll once that is settled.
 */
export function useReaderHold(parentRef: RefObject<HTMLElement | null>, pinned: RefObject<boolean>, lastScrollTop: RefObject<number>, moved?: (el: HTMLElement) => void) {
  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const atBottom = () => el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    // The rows opened from the newest turn and still open. While there are any, the view is held only for reading them.
    const reading = new Set<Element>();
    const hold = (following: boolean) => {
      pinned.current = following;
      reading.clear();
    };
    const onScroll = () => {
      const top = el.scrollTop;
      // The browser also moves up to stay in range when the view grows or the content shrinks, such as the
      // composer emptying after a send. That leaves the view at the bottom, so only rising above it lets go.
      if (top < lastScrollTop.current && !atBottom()) hold(false);
      else if (top > lastScrollTop.current && atBottom()) hold(true);
      lastScrollTop.current = top;
      moved?.(el);
    };
    // Input arrives before scroll events. Release the tail before a render or
    // ResizeObserver can undo the first few pixels of an upward gesture.
    const readUp = () => {
      if (el.scrollTop > 0) hold(false);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) readUp();
      else if (event.deltaY > 0 && atBottom()) hold(true);
    };
    let touchY: number | undefined;
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY;
      if (nextY !== undefined && touchY !== undefined && nextY > touchY) readUp();
      touchY = nextY;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (event.key === " " && event.target instanceof Element && event.target.closest('button, [role="button"], summary')) return;
      if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) readUp();
    };
    // The click arrives before the row changes, so it still says what it was.
    const onClick = (event: MouseEvent) => {
      const row = event.target instanceof Element ? event.target.closest(ROW) : null;
      if (!row) return;
      if (row.getAttribute("aria-expanded") === "false") {
        if (pinned.current || reading.size > 0) reading.add(row);
        pinned.current = false;
        return;
      }
      if (!reading.delete(row)) return;
      // A row that has left the conversation, as a turn's work does when it folds, is no longer being read.
      for (const other of reading) if (!other.isConnected) reading.delete(other);
      if (reading.size === 0) pinned.current = true;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("click", onClick);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, [parentRef, pinned, lastScrollTop, moved]);
}
