/** A place on a canvas a message points at: the canvas, and one layer on it when the link names one. */
export interface CanvasLink {
  canvasId: string;
  layerId: string | null;
}

/** A canvas link found in text: where it starts and ends, where it points, and the name a Markdown link gives it. */
export interface CanvasLinkMatch extends CanvasLink {
  start: number;
  end: number;
  name: string | null;
}

const ADDRESS = "openorc://canvas/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:#([A-Za-z0-9_-]{1,64}))?";
const EXACT = new RegExp(`^${ADDRESS}$`);
/** A Markdown link to a canvas, its name escaped as Markdown escapes it, or a bare address. */
const IN_TEXT = new RegExp(`\\[((?:[^\\[\\]\\\\\\n]|\\\\[^\\n]){0,200})\\]\\(${ADDRESS}\\)|${ADDRESS}(?![\\w#-])`, "g");

/** The address of a canvas, or of one layer on it. Only OpenOrc on the computer that holds the canvas opens it. */
export function canvasLink(canvasId: string, layerId?: string | null): string {
  return `openorc://canvas/${canvasId}${layerId ? `#${layerId}` : ""}`;
}

/** Where an address points, when it is a canvas link. */
export function parseCanvasLink(url: string): CanvasLink | null {
  const match = EXACT.exec(url.trim());
  return match ? { canvasId: match[1]!, layerId: match[2] ?? null } : null;
}

/** A Markdown link to a layer, or to the canvas, that reads as its name wherever Markdown is drawn. */
export function canvasLinkMarkdown(name: string, canvasId: string, layerId: string | null): string {
  const words = name
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\[\]]/g, "\\$&");
  return `[${words || (layerId ? "Layer" : "Canvas")}](${canvasLink(canvasId, layerId)})`;
}

/** Every canvas link in text, in order: Markdown ones with their names, and bare addresses. */
export function canvasLinksIn(text: string): CanvasLinkMatch[] {
  return [...text.matchAll(IN_TEXT)].map((match) => {
    const markdown = match[2] !== undefined;
    return {
      start: match.index,
      end: match.index + match[0].length,
      canvasId: (markdown ? match[2] : match[4])!,
      layerId: (markdown ? match[3] : match[5]) ?? null,
      name: markdown ? match[1]!.replace(/\\(.)/g, "$1") || null : null,
    };
  });
}
