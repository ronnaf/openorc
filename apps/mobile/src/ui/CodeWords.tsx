import { codeSpans } from "@openorc/client";
import { Fragment, useMemo } from "react";
import { Text as NativeText } from "react-native";
import { text as type, type TextStep } from "../generated/tokens";
import { codeSize } from "../thread/markdown-style";
import { cn } from "./cn";

/**
 * Words the agent wrote as Markdown but drawn as plain text, such as a step's name or a question's options: its `code`
 * in the code face, a step under the words around it, which are set at `size`. The code takes the ink a reply gives it,
 * or with `ink="words"` the words' own, so it steps back with them. It takes no fill, which a span of text can only
 * draw square.
 */
export function CodeWords({ text, size = "base", ink = "code" }: { text: string; size?: TextStep; ink?: "code" | "words" }) {
  const spans = useMemo(() => codeSpans(text), [text]);
  const style = useMemo(() => ({ fontSize: codeSize(type[size].size) }), [size]);
  return spans.map((span, index) =>
    span.code ? (
      <NativeText key={index} className={cn("font-mono", ink === "code" && "text-content-ink")} style={style}>
        {span.text}
      </NativeText>
    ) : (
      <Fragment key={index}>{span.text}</Fragment>
    ),
  );
}
