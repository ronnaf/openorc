import type { ReactNode } from "react";
import { WORKSPACE_ID } from "@openorc/protocol";
import { meterDots } from "../../lib/dashboard";
import { useSpaceProjects } from "../../lib/space-queries";

/**
 * A project's name by its id while the lists span several, and nothing while they are one project's: all of it is that
 * project's. The Workspace is named as the sidebar names it, since no project list holds it.
 */
export function useProjectNames(projectId: string | null): (id: string) => string | null {
  const projects = useSpaceProjects().data;
  return (id) => {
    if (projectId) return null;
    if (id === WORKSPACE_ID) return "No project";
    return projects?.find((project) => project.id === id)?.name ?? null;
  };
}

/** A list's quiet name, a hairline to the column's end, and what the list adds up to when that is worth a word. */
export function SectionHead({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <h2 className="dash-head">
      <span>{children}</span>
      <i className="dash-head-line" />
      {note ? <span className="dash-head-note">{note}</span> : null}
    </h2>
  );
}

/** A share of a hundred as ten dots. The number it stands for is always written beside it. */
export function Meter({ percent }: { percent: number }) {
  const lit = meterDots(percent);
  return (
    <span className="dash-meter" aria-hidden="true">
      {Array.from({ length: 10 }, (_, index) => (
        <i key={index} data-on={index < lit || undefined} />
      ))}
    </span>
  );
}

const DOT = 5;
const STEP = DOT + 3;

/**
 * Amounts over time as columns of dots that fill from the floor, each column's top dot its brightest and the newest
 * column in full ink. `levels` holds how many of `rows` dots each column lights.
 */
export function DotMatrix({ levels, rows, label }: { levels: number[]; rows: number; label: string }) {
  const newest = levels.length - 1;
  return (
    <svg className="dash-matrix" viewBox={`0 0 ${levels.length * STEP - 3} ${rows * STEP - 3}`} width="100%" role="img" aria-label={label}>
      {levels.flatMap((lit, column) =>
        Array.from({ length: rows }, (_, row) => {
          const height = rows - row;
          const on = height <= lit;
          return (
            <circle
              key={`${column}.${row}`}
              cx={column * STEP + DOT / 2}
              cy={row * STEP + DOT / 2}
              r={on ? DOT / 2 : 0.9}
              data-on={on || undefined}
              data-now={(on && column === newest) || undefined}
              style={on ? { opacity: 0.3 + 0.7 * (height / lit) ** 1.6 } : undefined}
            />
          );
        }),
      )}
    </svg>
  );
}
