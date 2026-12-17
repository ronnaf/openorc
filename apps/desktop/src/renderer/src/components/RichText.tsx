import { Component, memo, useEffect, useMemo, useState, type ComponentProps, type ErrorInfo, type ReactNode } from "react";
import { defaultTranslations, Streamdown, type CustomRenderer, type DiagramPlugin, type IconMap, type StreamdownProps } from "streamdown";
import { createCodePlugin } from "@streamdown/code";
import { math } from "@streamdown/math";
import { Check, Copy, Download, ExternalLink, Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from "./icons";
import { WorkingMark } from "./StateMark";
import { reportRendererError } from "../lib/renderer-errors";
import { syntaxThemes } from "../lib/syntax-colors";
import { useTheme } from "../lib/theme";

const icons = {
  CheckIcon: Check,
  CopyIcon: Copy,
  DownloadIcon: Download,
  ExternalLinkIcon: ExternalLink,
  // Streamdown asks its loader to turn; the cube moves by itself.
  Loader2Icon: () => <WorkingMark />,
  Maximize2Icon: Maximize2,
  RotateCcwIcon: RotateCcw,
  XIcon: X,
  ZoomInIcon: ZoomIn,
  ZoomOutIcon: ZoomOut,
} satisfies IconMap;

const code = createCodePlugin({ themes: [syntaxThemes.light, syntaxThemes.dark] });
let diagrams: Promise<DiagramPlugin> | undefined;
function loadDiagrams() {
  return (diagrams ??= import("@streamdown/mermaid")
    .then(({ createMermaidPlugin }) => createMermaidPlugin({ config: { securityLevel: "strict", startOnLoad: false } }))
    .catch((error) => {
      diagrams = undefined;
      throw error;
    }));
}
/** Diagrams in the app's own type, light on light and dark on dark. One object per theme, so a diagram redraws only when the theme turns. */
const diagramLooks = {
  light: { config: { theme: "neutral", fontFamily: "var(--font-sans)" } },
  dark: { config: { theme: "dark", fontFamily: "var(--font-sans)" } },
} as const;
const controls = { code: { copy: true, download: true }, table: { copy: true, download: true, fullscreen: true }, mermaid: { copy: true, download: true, fullscreen: true } };
// Main validates destinations and routes links into the sandboxed sidebar.
const linkSafety = { enabled: false };

/**
 * Streamdown's full screen views, a diagram's and a table's, close on Escape through a listener on the document, but
 * their own contents stop the key on its way there: after a click inside, on a zoom key say, Escape did nothing. The
 * window hears the key first and presses the view's own Exit, and the key goes no further, so it closes the view alone.
 */
function exitFullScreenOnEscape(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  const exits = document.querySelectorAll<HTMLButtonElement>(`[data-streamdown$="-fullscreen"] button[title="${defaultTranslations.exitFullscreen}"]`);
  const exit = exits[exits.length - 1];
  if (!exit) return;
  event.stopImmediatePropagation();
  exit.click();
}
if (typeof window !== "undefined") window.addEventListener("keydown", exitFullScreenOnEscape, true);

/** A missing lazy formatter must never take the conversation and composer with it. Why it failed goes to the renderer log. */
class FormattingBoundary extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    reportRendererError({ kind: "caught", where: "formatting", error, componentStack: info.componentStack });
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div>
        <p className="mb-2 text-sm" role="status">
          Formatting unavailable. Showing the original message.
        </p>
        <div className="whitespace-pre-wrap break-words">{this.props.text}</div>
      </div>
    );
  }
}

export interface RichTextProps extends StreamdownProps {
  /** Draw the code blocks of the languages they name. Pass the same list every render. */
  renderers?: CustomRenderer[];
}

type SpanProps = ComponentProps<"span"> & { node?: unknown; "data-sd-animate"?: unknown };

/**
 * A word of a streaming reply. Streamdown wraps every word in a span with its fade, and once a word has been shown it
 * keeps the span with a fade of no length, which ends where a plain word is (rich-text.css). Hundreds of those per
 * reply each held a finished animation and a style of their own, restyled and collected with every frame. A shown
 * word drops them, as it looks the same without.
 */
function StreamedWord({ node: _node, ...props }: SpanProps) {
  const { "data-sd-animate": fades, style, ...plain } = props;
  const fade = style as Record<string, unknown> | undefined;
  const shown = fades !== undefined && fade?.["--sd-duration"] === "0ms" && Object.keys(fade).every((key) => key.startsWith("--sd-"));
  return shown ? <span {...plain} /> : <span {...props} />;
}

/** One streaming-safe renderer for replies, task reports, and document previews. */
export const RichText = memo(function RichText({ children, renderers, ...props }: RichTextProps) {
  const hasDiagram = /(?:^|\n)\s*(?:`{3,}|~{3,})mermaid\b/.test(children ?? "");
  const [mermaid, setMermaid] = useState<DiagramPlugin>();
  const [diagramError, setDiagramError] = useState(false);
  useEffect(() => {
    if (!hasDiagram || mermaid) return;
    let active = true;
    loadDiagrams()
      .then((plugin) => {
        if (active) setMermaid(plugin);
      })
      .catch(() => {
        if (active) setDiagramError(true);
      });
    return () => {
      active = false;
    };
  }, [hasDiagram, mermaid]);
  const plugins = useMemo(() => ({ code, math, mermaid, ...(renderers && { renderers }) }), [mermaid, renderers]);
  const look = useTheme((s) => s.resolved);
  const { animated, components: given } = props;
  const components = useMemo(() => (animated ? { span: StreamedWord, ...given } : given), [animated, given]);
  return (
    <FormattingBoundary text={children ?? ""}>
      <Streamdown
        plugins={plugins}
        controls={controls}
        linkSafety={linkSafety}
        lineNumbers={false}
        codeBlockMaxHeight="480px"
        tableMaxHeight="480px"
        mermaid={diagramLooks[look]}
        {...props}
        components={components}
        icons={icons}
      >
        {children}
      </Streamdown>
      {diagramError && hasDiagram && (
        <p className="text-sm text-ink-3" role="status">
          The diagram renderer could not load. Its source is shown above.
        </p>
      )}
    </FormattingBoundary>
  );
});
