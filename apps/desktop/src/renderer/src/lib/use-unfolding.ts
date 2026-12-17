import { useEffect, useState } from "react";
import { PANE_MS } from "./motion";

/**
 * Whether a fold is opening now: from the render it opens in until its box has grown, so what it opens comes in as it
 * grows. Never at mount, so what is already open stays put. Set while rendering, as `useVisited` is, so the box is
 * marked in the frame it opens.
 */
export function useUnfolding(open: boolean): boolean {
  const [was, setWas] = useState(open);
  const [unfolding, setUnfolding] = useState(false);
  if (open !== was) {
    setWas(open);
    setUnfolding(open);
  }
  useEffect(() => {
    if (!unfolding) return;
    const grown = setTimeout(() => setUnfolding(false), PANE_MS);
    return () => clearTimeout(grown);
  }, [unfolding]);
  return unfolding;
}
