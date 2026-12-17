import { Fragment, useMemo } from "react";
import { codeSpans } from "@openorc/client";

/** Words the agent wrote as Markdown but drawn as plain text, such as a step's name or a question: its `code` as a reply draws it. */
export function CodeWords({ text }: { text: string }) {
  const spans = useMemo(() => codeSpans(text), [text]);
  return spans.map((span, index) =>
    span.code ? (
      <code key={index} className="inline-code">
        {span.text}
      </code>
    ) : (
      <Fragment key={index}>{span.text}</Fragment>
    ),
  );
}
