/** A piece of a line of words: plain, or code the writer set in backticks. */
export interface CodeSpan {
  text: string;
  code: boolean;
}

/** A run of backticks, the code, and the same run again, as Markdown reads a code span. */
const SPAN = /(?<!`)(`+)(?!`)([\s\S]+?)(?<!`)\1(?!`)/g;

/**
 * Words with their `code` apart, for words drawn as plain text that the agent wrote as Markdown: a step's name, a
 * question. A backtick with no partner stays a backtick.
 */
export function codeSpans(text: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let from = 0;
  for (const match of text.matchAll(SPAN)) {
    if (match.index > from) spans.push({ text: text.slice(from, match.index), code: false });
    const code = match[2]!;
    // One space inside each end lets code start or end with a backtick; it is not part of the code.
    spans.push({ text: /^ .*\S.* $/s.test(code) ? code.slice(1, -1) : code, code: true });
    from = match.index + match[0].length;
  }
  if (from < text.length) spans.push({ text: text.slice(from), code: false });
  return spans;
}
