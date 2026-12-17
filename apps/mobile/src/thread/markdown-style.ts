import type { MarkdownStyle } from "react-native-enriched-markdown";
import { fonts, syntax, text } from "../generated/tokens";
import type { Palette } from "../ui/mode";

// Headings take size, not weight: the interface has one weight.
const heading = (step: keyof typeof text, palette: Palette, fontFamily: string) => ({
  fontFamily,
  fontWeight: "normal",
  fontSize: text[step].size,
  lineHeight: text[step].lineHeight,
  color: palette.ink,
  marginTop: 20,
  marginBottom: 14,
});

/** The size code takes among words of `size`: a step under them, as the code face draws larger than the words' own. */
export const codeSize = (size: number) => Math.round(size * 0.86);

/**
 * How prose reads: a reply; a note such as a message another thread sent, which the desktop sets a step smaller in
 * ink-2; or what an agent was asked and what it reported, which its card sets a step smaller with blocks close together
 * and headings a step of ink above their words rather than a size, code in their words' ink, the brief in the quieter
 * ink.
 */
export type MarkdownTone = "reply" | "note" | "brief" | "report";
/** Quiet prose a step smaller than a reply, on the 22 pt pitch the turn's other quiet prose keeps. */
const quiet = { ...text.base, lineHeight: 22 };
/** The pitch of a tone's lines, for holding its words to whole lines. */
export const toneLineHeight = (tone: MarkdownTone) => tones[tone].size.lineHeight;
const tones = {
  reply: { size: text.md, ink: "prose-ink", code: "content-ink", headings: null, gap: 14 },
  note: { size: quiet, ink: "ink-2", code: "content-ink", headings: null, gap: 14 },
  brief: { size: quiet, ink: "ink-3", code: "ink-3", headings: "ink-2", gap: 8 },
  report: { size: quiet, ink: "ink-2", code: "ink-2", headings: "ink", gap: 8 },
} as const satisfies Record<MarkdownTone, { size: { size: number; lineHeight: number }; ink: keyof Palette; code: keyof Palette; headings: keyof Palette | null; gap: number }>;

/**
 * A reply in the desktop's prose recipe (rich-text.css and the transcript's reply rules): its reading step in the text face and
 * one weight, in the palette's reading ink with headings and bold in title ink, lists after faint 4 pt dots, inline code at 0.86 em on the
 * content fill, code blocks as r16 fills in 12 pt mono at 1.7, links in content ink, tables with hairline rows.
 * `hairline` is the screen's thinnest line.
 */
export function markdownStyle(palette: Palette, mode: keyof typeof syntax, hairline: number, tone: MarkdownTone = "reply", native = false): MarkdownStyle {
  const { size, ink, code: codeInk, headings, gap } = tones[tone];
  const face = native ? "System" : fonts.text;
  const body = { fontFamily: face, fontSize: size.size, lineHeight: size.lineHeight };
  const code = codeSize(size.size);
  const flat = headings ? { ...body, fontWeight: "normal", color: palette[headings], marginTop: 14, marginBottom: gap } : null;
  return {
    paragraph: { ...body, color: palette[ink], marginTop: 0, marginBottom: gap },
    h1: flat ?? heading("title-sm", palette, face),
    h2: flat ?? heading("xl", palette, face),
    h3: flat ?? heading("lg", palette, face),
    h4: flat ?? { ...heading("prose", palette, face), lineHeight: text.lg.lineHeight },
    h5: flat ?? { ...heading("prose", palette, face), lineHeight: text.lg.lineHeight },
    h6: flat ?? { ...heading("prose", palette, face), lineHeight: text.lg.lineHeight },
    strong: { fontFamily: native ? "System" : fonts.bold, fontWeight: native ? "bold" : "normal", color: palette.ink },
    em: { fontFamily: face, fontStyle: "italic" },
    list: {
      ...body,
      color: palette[ink],
      bulletColor: palette["ink-4"],
      bulletSize: 4,
      markerColor: palette["ink-4"],
      gapWidth: 12,
      marginLeft: 0,
      itemSpacing: 8,
      marginTop: 0,
      marginBottom: gap,
    },
    code: { fontFamily: fonts.mono, fontSize: code, color: palette[codeInk], backgroundColor: palette["content-soft"], borderColor: "transparent" },
    codeBlock: {
      fontFamily: fonts.mono,
      fontSize: 12,
      lineHeight: Math.round(12 * 1.7 * 10) / 10,
      color: palette.ink,
      backgroundColor: palette["surface-2"],
      borderColor: "transparent",
      borderWidth: 0,
      borderRadius: 16,
      padding: 16,
      marginTop: 16,
      marginBottom: 16,
      // The desktop's code themes, which design-sync reads from the Shiki themes the desktop renders code with.
      syntaxColors: syntax[mode],
    },
    link: { fontFamily: face, color: palette["content-ink"], underline: true },
    blockquote: { ...body, color: palette["ink-2"], borderColor: palette["line-strong"], borderWidth: hairline, gapWidth: 16, backgroundColor: "transparent", marginTop: 16, marginBottom: 16 },
    thematicBreak: { color: palette.line, height: hairline, marginTop: 24, marginBottom: 24 },
    table: {
      fontFamily: face,
      fontWeight: "normal",
      fontSize: text.base.size,
      lineHeight: Math.round(text.base.size * 1.6 * 10) / 10,
      color: palette.ink,
      headerFontFamily: face,
      headerTextColor: palette["ink-3"],
      headerBackgroundColor: palette["surface-2"],
      rowEvenBackgroundColor: palette.surface,
      rowOddBackgroundColor: palette.surface,
      borderColor: palette.line,
      borderWidth: hairline,
      borderRadius: 16,
      cellPaddingHorizontal: 14,
      cellPaddingVertical: 10,
      marginTop: 16,
      marginBottom: 16,
    },
    taskList: { checkedColor: palette.ink, borderColor: palette["line-strong"], checkmarkColor: palette.surface, checkedTextColor: palette["ink-3"], checkedStrikethrough: false },
  };
}
