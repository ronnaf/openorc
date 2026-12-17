import type { CSSProperties } from "react";
import type { DiffRow } from "@openorc/client";

/** A highlighter's tokens for each line: its text in runs, each with the classes that color it. */
export type CodeTokens = { text: string; classes: string }[][];

/** How a row's sign is drawn and read out; an unchanged row has neither. */
const SIGNS: Record<DiffRow["sign"], { mark: string; label?: string }> = { "+": { mark: "+", label: "Added" }, "-": { mark: "−", label: "Removed" }, " ": { mark: "" } };

/** How far a line's code is indented, in characters, a tab as the four the rows draw it. */
function indent(text: string): number {
  const lead = /^[ \t]*/.exec(text)![0];
  return lead.length + 3 * (lead.split("\t").length - 1);
}

/**
 * An edit's hunks as rows: a column of line numbers when the edit gave any, a column of signs when it took out or put
 * in lines, and the line itself, colored once `tokens` for the rows in order arrive. A space parts one hunk from the
 * next.
 */
export function DiffRows({ hunks, tokens }: { hunks: DiffRow[][]; tokens?: CodeTokens | null }) {
  const numbered = hunks.some((hunk) => hunk.some((row) => row.line !== null));
  const signed = hunks.some((hunk) => hunk.some((row) => row.sign !== " "));
  const rows = hunks.flatMap((hunk, at) => hunk.map((row, index) => ({ row, parted: at > 0 && index === 0 })));
  return (
    <div className="work-diff-rows" data-numbered={numbered || undefined} data-signed={signed || undefined}>
      {rows.map(({ row, parted }, index) => (
        <div key={index} className="work-diff-row" data-sign={row.sign === " " ? undefined : row.sign} data-parted={parted || undefined}>
          {numbered ? <span className="work-diff-number">{row.line ?? ""}</span> : null}
          {signed ? (
            <span className="work-diff-sign" aria-label={SIGNS[row.sign].label}>
              {SIGNS[row.sign].mark}
            </span>
          ) : null}
          {/* A line that wraps carries on under its own code, past its indent. */}
          <code className="work-diff-text" style={{ "--hang": `${indent(row.text)}ch` } as CSSProperties}>
            {tokens?.[index]?.length
              ? tokens[index]!.map((token, at) =>
                  token.classes ? (
                    <span key={at} className={token.classes}>
                      {token.text}
                    </span>
                  ) : (
                    token.text
                  ),
                )
              : row.text || " "}
          </code>
        </div>
      ))}
    </div>
  );
}
