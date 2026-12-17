import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { ChevronDown } from "./icons";
import "./MoreLines.css";

/**
 * A quiet line that opens what a box of code or a list holds back, its chevron pointing where it opens. Under code
 * the chevron leads, in the place of a command's `$ `; under words it follows them, so they start on their edge. A
 * press that also closes names it in `opened`, swapped in place for its words once open, each with its own chevron.
 */
export function MoreLines({
  up = false,
  under = "code",
  opened,
  expanded,
  hidden,
  className,
  onPress,
  children,
}: {
  up?: boolean;
  under?: "code" | "words";
  opened?: ReactNode;
  expanded?: boolean;
  hidden?: boolean;
  className?: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const label = (words: ReactNode, turned: boolean, away = false) => (
    <span className="more-lines-label" aria-hidden={away || undefined}>
      {under === "code" ? <ChevronDown size={12} data-up={turned || undefined} /> : null}
      {words}
      {under === "words" ? <ChevronDown size={12} data-up={turned || undefined} /> : null}
    </span>
  );
  return (
    <button type="button" className={cn("more-lines", className)} data-under={under} aria-expanded={expanded} hidden={hidden} onClick={onPress}>
      {opened === undefined ? (
        label(children, up)
      ) : (
        <span className="motion-swap">
          {label(children, false, expanded)}
          {label(opened, true, !expanded)}
        </span>
      )}
    </button>
  );
}
