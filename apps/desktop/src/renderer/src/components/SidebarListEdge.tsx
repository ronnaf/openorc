import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { edgeWords, nearestPast, pastEdges, scrollToBring, type EdgeTarget, type ListEdges, type ThreadStatus } from "@openorc/client";
import type { ThreadSummary } from "@openorc/protocol";
import { prefersReducedMotion } from "../lib/motion";
import { cn } from "../lib/cn";
import { ChevronDown } from "./icons";
import { ThreadStatusIndicator } from "./ThreadStatusIndicator";

/** Something in the list that calls the person, and the element that stands for it: its row, or a folded project's label. */
export type EdgeCall = { thread: ThreadSummary; subthreads: ThreadStatus | null; anchor: string };

/** The height of an edge's line, which covers that much of the list's view. */
const LINE = 28;

const NONE: ListEdges = { above: [], below: [] };

/** The label stuck over the list's top, if one is, and how much of the top it covers. */
type Head = { cover: number; label: HTMLElement | null };

const NO_HEAD: Head = { cover: 0, label: null };

/**
 * Where each call's element sits, in the list's own coordinates. A call anchored on the stuck label itself, as a folded
 * project's is, is in view however much of the top that label covers, so it is placed under the cover rather than in it.
 */
function measure(list: HTMLElement, calls: readonly EdgeCall[], head: Head = NO_HEAD): EdgeTarget[] {
  const box = list.getBoundingClientRect();
  return calls.flatMap((call) => {
    const anchor = list.querySelector(call.anchor);
    if (!anchor) return [];
    const at = anchor.getBoundingClientRect();
    const shift = head.label?.contains(anchor) ? head.cover : 0;
    return [{ id: call.thread.id, top: at.top - box.top + list.scrollTop + shift, bottom: at.bottom - box.top + list.scrollTop + shift }];
  });
}

const same = (a: ListEdges, b: ListEdges) => a.above.join() === b.above.join() && a.below.join() === b.below.join();

/**
 * The label stuck over the list's top (`stuck` finds those labels) while its group's rows scroll under it, and how much
 * of the top it covers: its height, less what the next group's label has pushed out of view. Rows under it are not in
 * view. A label whose group starts at the list's top sits in its own place with nothing under it, as the first one does
 * while the list rests, so it covers nothing.
 */
function stuckLabel(list: HTMLElement, stuck: string): Head {
  const top = list.getBoundingClientRect().top;
  for (const label of list.querySelectorAll<HTMLElement>(stuck)) {
    const box = label.getBoundingClientRect();
    const group = label.parentElement?.getBoundingClientRect().top ?? box.top;
    if (box.top <= top + 0.5 && box.bottom > top && group < top - 0.5) return { cover: Math.round(box.bottom - top), label };
  }
  return NO_HEAD;
}

/** The label that will stick over an element's group once the list scrolls to it, unless the element is that label. */
function labelOver(list: HTMLElement, element: Element, stuck: string): HTMLElement | null {
  for (let group = element.parentElement; group && group !== list; group = group.parentElement) {
    const label = [...group.children].find((child): child is HTMLElement => child instanceof HTMLElement && child.matches(stuck));
    if (label) return label.contains(element) ? null : label;
  }
  return null;
}

/** The height of the label that will stick over a call's element once the list scrolls to it, or none. */
function roomOver(list: HTMLElement, call: EdgeCall | undefined, stuck: string | undefined): number {
  const anchor = call && stuck ? list.querySelector(call.anchor) : null;
  const label = anchor && stuck ? labelOver(list, anchor, stuck) : null;
  return label?.getBoundingClientRect().height ?? 0;
}

/**
 * What calls the person past each edge of a scrolling list, measured as it scrolls, resizes and renders, and a press that
 * brings the nearest one past an edge whole into view. `stuck` finds the labels that stick to the list's top while their
 * rows scroll under them: what one covers counts as past the top, and `cover` is how much it covers, for the list's fade
 * and top line to start under it.
 */
export function useListEdges(calls: readonly EdgeCall[], stuck?: string) {
  const list = useRef<HTMLElement | null>(null);
  const latest = useRef(calls);
  latest.current = calls;
  const [edges, setEdges] = useState<ListEdges>(NONE);
  const [cover, setCover] = useState(0);
  const update = useCallback(() => {
    const element = list.current;
    if (!element) return;
    const head = stuck ? stuckLabel(element, stuck) : NO_HEAD;
    const next = pastEdges(measure(element, latest.current, head), { top: element.scrollTop + head.cover, bottom: element.scrollTop + element.clientHeight }, LINE);
    setEdges((old) => (same(old, next) ? old : next));
    setCover(head.cover);
  }, [stuck]);
  const ref = useCallback(
    (element: HTMLElement | null) => {
      list.current = element;
      if (!element) return;
      element.addEventListener("scroll", update, { passive: true });
      const resized = new ResizeObserver(update);
      resized.observe(element);
      return () => {
        element.removeEventListener("scroll", update);
        resized.disconnect();
      };
    },
    [update],
  );
  useLayoutEffect(update);
  const bring = (edge: keyof ListEdges) => {
    const element = list.current;
    const id = nearestPast(edges, edge);
    const target = element && measure(element, latest.current).find((each) => each.id === id);
    if (!element || !target) return;
    // Brought up from above, it lands clear of the line and of its own group's label, which sticks over it once the
    // list is there, whether or not a label is stuck as the press comes.
    const call = latest.current.find((each) => each.thread.id === id);
    const clear = { ...target, top: target.top - (edge === "above" ? roomOver(element, call, stuck) : 0) };
    element.scrollTo({ top: scrollToBring(clear, { top: element.scrollTop, height: element.clientHeight }, LINE), behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };
  return { ref, edges, cover, bring };
}

/** The lines at the list's edges: what calls the person past each, its mark and title when one, how many when several. */
export function ListEdgeLines({ edges, calls, onBring }: { edges: ListEdges; calls: readonly EdgeCall[]; onBring: (edge: keyof ListEdges) => void }) {
  const byId = new Map(calls.map((call) => [call.thread.id, call]));
  return (["above", "below"] as const).map((edge) => {
    const past = edges[edge];
    if (!past.length) return null;
    const one = past.length === 1 ? byId.get(past[0]!) : undefined;
    const words = edgeWords(past, (id) => byId.get(id)?.thread.title ?? "");
    return (
      <button key={edge} type="button" className="sidebar-edge-line no-drag" data-edge={edge} onClick={() => onBring(edge)}>
        <ChevronDown size={14} className={cn("sidebar-edge-chevron", edge === "above" && "rotate-180")} />
        <span className="sidebar-edge-words" data-tip={one ? one.thread.title : undefined}>
          {words}
        </span>
        {one ? <ThreadStatusIndicator thread={one.thread} subthreads={one.subthreads} className="sidebar-edge-mark" /> : null}
      </button>
    );
  });
}
