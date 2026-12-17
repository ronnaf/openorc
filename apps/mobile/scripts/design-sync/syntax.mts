import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The code colors the phone's Markdown takes, by its own token kinds, each read as a TextMate scope. */
const kinds = {
  keyword: "keyword.control",
  operator: "keyword.operator",
  punctuation: "punctuation.separator",
  string: "string.quoted",
  number: "constant.numeric",
  constant: "constant.language",
  comment: "comment.line",
  function: "entity.name.function",
  type: "entity.name.type",
  variable: "variable.other",
  property: "support.type.property-name",
  tag: "entity.name.tag",
  attribute: "entity.other.attribute-name",
  embedded: "meta.embedded",
} as const;

type Theme = { type: "light" | "dark"; colors?: Record<string, string>; tokenColors: { scope?: string | string[]; settings: { foreground?: string } }[] };

/** TextMate matching, as far as code colors need it: the longest rule that is a whole-segment prefix of the scope. */
function colorFor(theme: Theme, scope: string): string {
  let best: { length: number; color: string } | null = null;
  for (const rule of theme.tokenColors) {
    const color = rule.settings.foreground;
    if (!color) continue;
    for (const selector of [rule.scope ?? []].flat()) {
      if (selector.includes(" ")) continue;
      if ((scope === selector || scope.startsWith(`${selector}.`)) && (!best || selector.length > best.length)) best = { length: selector.length, color };
    }
  }
  const color = best?.color ?? theme.colors?.["editor.foreground"];
  if (!color) throw new Error(`no color for ${scope}`);
  return color.toLowerCase();
}

/**
 * The desktop's syntax palette as the TextMate themes its editor, diffs and chat code read (lib/syntax-colors.ts),
 * mapped to the phone's token kinds per mode.
 */
export async function readSyntax(desktop: string): Promise<Record<"light" | "dark", Record<keyof typeof kinds, string>>> {
  const source = resolve(desktop, "src/renderer/src/lib/syntax-colors.ts");
  const { syntaxThemes } = (await import(pathToFileURL(source).href)) as { syntaxThemes?: Record<"light" | "dark", Theme> };
  if (!syntaxThemes?.light || !syntaxThemes.dark) throw new Error("lib/syntax-colors.ts no longer exports syntaxThemes as one light and one dark theme");
  const read = (theme: Theme) => Object.fromEntries(Object.entries(kinds).map(([kind, scope]) => [kind, colorFor(theme, scope)])) as Record<keyof typeof kinds, string>;
  return { light: read(syntaxThemes.light), dark: read(syntaxThemes.dark) };
}
