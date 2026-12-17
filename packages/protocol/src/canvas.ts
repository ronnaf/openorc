import { z } from "zod";

/**
 * Canvases: a project's boards where people and their agents design screens and draw diagrams together. Every layer but
 * a connector is one HTML element with inline CSS; connectors are the arrows that join layers. The core holds each
 * canvas and applies every edit in one order; windows draw it and agents read and write it through the `canvas` tool.
 */

/** Limits a canvas keeps whoever writes to it. */
export const CANVAS_LIMITS = { layers: 20_000, opsPerEdit: 5_000, text: 100_000, svg: 200_000, name: 200, fileBytes: 100 * 1024 * 1024 } as const;

/** Why an edit that would take a canvas past its layers is refused, by the core and by a window before it shows the edit. */
export const CANVAS_FULL = `A canvas holds at most ${CANVAS_LIMITS.layers.toLocaleString("en-US")} layers.`;
/** What a call on a deleted canvas is told. A window knows by it that trying again cannot work. */
export const CANVAS_GONE = "This canvas no longer exists.";

/** CSS declarations in React's camelCase form. A number means pixels unless the property is unitless. */
export type CanvasStyle = Record<string, string | number>;

/** A run of rich text with its own inline style, such as one bold word in a sentence. */
export interface CanvasTextSpan {
  text: string;
  style?: CanvasStyle;
  href?: string;
}

export type CanvasSide = "top" | "right" | "bottom" | "left";

/**
 * One end of a connector: a layer it is attached to, or a free point in canvas coordinates. An attached end leaves
 * from `side` when it has one, and otherwise from whichever side faces the other end.
 */
export type CanvasConnectorEnd = { id: string; side?: CanvasSide } | { x: number; y: number };

/** How a connector runs between its ends. */
export type CanvasConnectorRoute = "straight" | "elbow" | "curve";

/** What a connector draws at one end. */
export type CanvasConnectorCap = "none" | "arrow" | "dot";

export interface CanvasConnector {
  from: CanvasConnectorEnd;
  to: CanvasConnectorEnd;
  route: CanvasConnectorRoute;
  start: CanvasConnectorCap;
  end: CanvasConnectorCap;
}

export type CanvasNodeType = "frame" | "text" | "image" | "svg" | "connector";

export interface CanvasNode {
  id: string;
  type: CanvasNodeType;
  /** The containing layer, or the canvas id for a layer placed directly on the canvas. Connectors always sit on the canvas. */
  parentId: string;
  /** Fractional order among siblings. Later siblings paint on top. */
  index: string;
  name: string;
  /** A connector reads `color`, `strokeWidth` and `strokeDasharray`; other layers are drawn by their CSS. */
  style: CanvasStyle;
  /** The HTML element this layer is, when it is not the type's default (div for frames, p for text). */
  tag?: string;
  /** Attributes that belong to the element's code, such as alt, placeholder or aria-label. */
  attrs?: Record<string, string>;
  /** A text layer's words, or a connector's label. */
  text?: string;
  /** Rich text. When present, the runs in order make up `text`, which always holds the plain text too. */
  spans?: CanvasTextSpan[];
  /** Image source: an image the canvas keeps (`asset:<file>`) or an https URL. */
  src?: string;
  /** Sanitized SVG markup. */
  svg?: string;
  hidden?: boolean;
  locked?: boolean;
  /** Intent for this layer in a person's own words, for agents and teammates. */
  note?: string;
  connector?: CanvasConnector;
}

/** A JSON merge patch for one layer: listed keys replace, null removes an optional key. Style and attrs merge one level deep. */
export interface CanvasNodePatch {
  type?: CanvasNodeType;
  parentId?: string;
  index?: string;
  name?: string;
  tag?: string | null;
  text?: string | null;
  spans?: CanvasTextSpan[] | null;
  src?: string | null;
  svg?: string | null;
  hidden?: boolean | null;
  locked?: boolean | null;
  note?: string | null;
  connector?: CanvasConnector | null;
  style?: Record<string, string | number | null>;
  attrs?: Record<string, string | null>;
}

/** One change to a canvas. Removing a layer removes everything inside it too. */
export type CanvasOp = { op: "put"; node: CanvasNode } | { op: "patch"; id: string; patch: CanvasNodePatch } | { op: "remove"; id: string };

export const CanvasId = z.uuid();
/** Layer ids the canvas makes are 16 base62 characters; a canvas id is a parent too. */
export const CanvasLayerId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const Index = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[0-9A-Za-z]+$/);
const Short = z.string().max(CANVAS_LIMITS.name);
const Property = z.string().min(1).max(100);
const Value = z.union([z.string().max(20_000), z.number().finite()]);
const Style = z.record(Property, Value);
const StylePatch = z.record(Property, Value.nullable());
const Attrs = z.record(z.string().min(1).max(100), z.string().max(20_000));
const Span: z.ZodType<CanvasTextSpan> = z.object({ text: z.string().max(CANVAS_LIMITS.text), style: Style.optional(), href: z.string().max(4_000).optional() }).strict();
const Spans = z.array(Span).max(2_000);
const Point = z.number().finite();
const Side = z.enum(["top", "right", "bottom", "left"]);
const ConnectorEnd: z.ZodType<CanvasConnectorEnd> = z.union([z.object({ id: CanvasLayerId, side: Side.optional() }).strict(), z.object({ x: Point, y: Point }).strict()]);
const Cap = z.enum(["none", "arrow", "dot"]);
const Connector: z.ZodType<CanvasConnector> = z.object({ from: ConnectorEnd, to: ConnectorEnd, route: z.enum(["straight", "elbow", "curve"]), start: Cap, end: Cap }).strict();
const NodeType = z.enum(["frame", "text", "image", "svg", "connector"]);

export const CanvasNodeSchema: z.ZodType<CanvasNode> = z
  .object({
    id: CanvasLayerId,
    type: NodeType,
    parentId: CanvasLayerId,
    index: Index,
    name: Short,
    style: Style,
    tag: z.string().min(1).max(40).optional(),
    attrs: Attrs.optional(),
    text: z.string().max(CANVAS_LIMITS.text).optional(),
    spans: Spans.optional(),
    src: z.string().max(8_000).optional(),
    svg: z.string().max(CANVAS_LIMITS.svg).optional(),
    hidden: z.boolean().optional(),
    locked: z.boolean().optional(),
    note: z.string().max(4_000).optional(),
    connector: Connector.optional(),
  })
  .strict();

const NodePatch: z.ZodType<CanvasNodePatch> = z
  .object({
    type: NodeType.optional(),
    parentId: CanvasLayerId.optional(),
    index: Index.optional(),
    name: Short.optional(),
    tag: z.string().min(1).max(40).nullable().optional(),
    text: z.string().max(CANVAS_LIMITS.text).nullable().optional(),
    spans: Spans.nullable().optional(),
    src: z.string().max(8_000).nullable().optional(),
    svg: z.string().max(CANVAS_LIMITS.svg).nullable().optional(),
    hidden: z.boolean().nullable().optional(),
    locked: z.boolean().nullable().optional(),
    note: z.string().max(4_000).nullable().optional(),
    connector: Connector.nullable().optional(),
    style: StylePatch.optional(),
    attrs: z.record(z.string().min(1).max(100), z.string().max(20_000).nullable()).optional(),
  })
  .strict();

export const CanvasOpSchema: z.ZodType<CanvasOp> = z.discriminatedUnion("op", [
  z.object({ op: z.literal("put"), node: CanvasNodeSchema }).strict(),
  z.object({ op: z.literal("patch"), id: CanvasLayerId, patch: NodePatch }).strict(),
  z.object({ op: z.literal("remove"), id: CanvasLayerId }).strict(),
]);

export interface CanvasSummary {
  id: string;
  projectId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

/** A canvas as a window opens it: its record and every layer, as the core holds them now. */
export interface CanvasDocument {
  canvas: CanvasSummary;
  nodes: CanvasNode[];
}

/** The kinds Google Fonts sorts its typefaces into. */
export const canvasFontCategories = ["sans-serif", "serif", "display", "handwriting", "monospace"] as const;
export type CanvasFontCategory = (typeof canvasFontCategories)[number];

/** A typeface a canvas can draw in: a Google Fonts family, by name. */
export interface CanvasFontFamily {
  family: string;
  category: CanvasFontCategory;
}

/** One file of a typeface, kept once on this computer and named by the SHA-256 of its bytes. */
export interface CanvasFontFace {
  family: string;
  file: string;
  /** A weight, or a range for a file that holds every weight between: "400", "100 900". */
  weight: string;
  style: "normal" | "italic";
  /** The letters the file covers, when it covers only some. */
  unicodeRange: string | null;
}

/** A typeface's file with its bytes, base64, for a page to draw in without loading anything. */
export interface CanvasFontData extends CanvasFontFace {
  data: string;
}

/** Image types a canvas keeps as files of its own. */
export const CanvasImageType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export type CanvasImageType = z.infer<typeof CanvasImageType>;

export const canvasRpcParams = {
  "canvas.list": z.object({ projectId: z.string().min(1).max(200) }).strict(),
  "canvas.create": z.object({ projectId: z.string().min(1).max(200), name: Short.optional() }).strict(),
  "canvas.rename": z.object({ canvasId: CanvasId, name: Short.min(1) }).strict(),
  "canvas.delete": z.object({ canvasId: CanvasId }).strict(),
  "canvas.open": z.object({ canvasId: CanvasId }).strict(),
  /**
   * One edit of a window's. `client` names the window's open copy and `seq` the edit, so the copy knows its own edit
   * when every window hears it back.
   */
  "canvas.apply": z.object({ canvasId: CanvasId, client: z.string().min(1).max(64), seq: z.number().int().positive(), ops: z.array(CanvasOpSchema).max(CANVAS_LIMITS.opsPerEdit) }).strict(),
  /** Writes the canvas as one file where the person picks in the Save dialog. Null when they cancel. */
  "canvas.export": z.object({ canvasId: CanvasId }).strict(),
  /** A canvas file's contents, as a person dropped or picked it, as a new canvas of the project. The file's name, however long, names a canvas that has none. */
  "canvas.import": z.object({ projectId: z.string().min(1).max(200), fileName: z.string().max(1_000), content: z.string().max(CANVAS_LIMITS.fileBytes) }).strict(),
  /** Keeps an image for a canvas and returns the source its image layers use. `data` is base64. */
  "canvas.addImage": z
    .object({
      canvasId: CanvasId,
      type: CanvasImageType,
      data: z
        .string()
        .min(1)
        .max(45 * 1024 * 1024),
    })
    .strict(),
  /** Every typeface a canvas can draw in, most used first. */
  "canvas.fonts": z.object({}).strict(),
  /** A typeface's files, downloaded once. Empty for a family Google Fonts doesn't have. */
  "canvas.loadFont": z.object({ family: z.string().min(1).max(100) }).strict(),
  /** A small file that draws only the family's name, to show it in its own typeface. Null when it can't be had. */
  "canvas.fontPreview": z.object({ family: z.string().min(1).max(100) }).strict(),
  /** Layers as a PNG for a person to paste elsewhere, each with what is inside it. `data` is base64. */
  "canvas.png": z.object({ canvasId: CanvasId, ids: z.array(CanvasLayerId).min(1).max(1_000) }).strict(),
};

export interface CanvasRpcResults {
  "canvas.list": CanvasSummary[];
  "canvas.create": CanvasSummary;
  "canvas.rename": CanvasSummary;
  "canvas.delete": null;
  "canvas.open": CanvasDocument;
  "canvas.apply": null;
  "canvas.export": { path: string } | null;
  "canvas.import": CanvasSummary;
  "canvas.addImage": { src: string };
  "canvas.fonts": CanvasFontFamily[];
  "canvas.loadFont": CanvasFontData[];
  "canvas.fontPreview": { data: string } | null;
  "canvas.png": { data: string };
}

/**
 * An edit as the core applied it, to every window, in the order it applied them. `client` and `seq` name a window's
 * own edit; an agent's carries the thread it works in.
 */
export const CanvasChangePush = z.object({
  type: z.literal("canvas.change"),
  canvasId: z.string(),
  client: z.string().nullable(),
  seq: z.number().int().nullable(),
  threadId: z.string().nullable(),
  ops: z.array(CanvasOpSchema),
});
export type CanvasChangePush = z.infer<typeof CanvasChangePush>;

/** An agent asked to show a canvas in its conversation's panel. Every window hears it; the one showing that conversation opens it. */
export const CanvasPanelPush = z.object({ type: z.literal("canvas.panel"), surface: z.string(), canvasId: z.string(), name: z.string() });
export type CanvasPanelPush = z.infer<typeof CanvasPanelPush>;

const DiagramBox = z
  .object({
    key: z.string().min(1).max(100),
    label: z.string().min(1).max(500),
    shape: z.enum(["box", "pill", "ellipse", "note"]).optional(),
    tone: z.enum(["neutral", "blue", "green", "amber", "red", "purple"]).optional(),
  })
  .strict();
const DiagramLink = z.object({ from: z.string().min(1).max(100), to: z.string().min(1).max(100), label: z.string().max(200).optional(), dashed: z.boolean().optional() }).strict();
export type CanvasDiagramBox = z.infer<typeof DiagramBox>;
export type CanvasDiagramLink = z.infer<typeof DiagramLink>;

/** The `canvas` tool's input. Flat, because some providers drop tools whose schema is a union. */
export const CanvasToolInput = z
  .object({
    action: z.enum(["list", "create", "read", "write", "update", "delete", "diagram", "connect", "picture"]),
    /** A canvas's id, or a link to it as a message carries one. */
    canvasId: z.string().max(200).optional(),
    name: Short.optional(),
    /** A layer's id, or a link to it as a message carries one. */
    id: z.string().max(200).optional(),
    ids: z.array(z.string().max(100)).max(1_000).optional(),
    html: z.string().max(1_000_000).optional(),
    parentId: z.string().max(100).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    /** CSS in camelCase, values as strings; an empty string removes a property. */
    style: z.record(Property, z.string().max(20_000)).optional(),
    text: z.string().max(CANVAS_LIMITS.text).optional(),
    boxes: z.array(DiagramBox).max(300).optional(),
    links: z.array(DiagramLink).max(600).optional(),
    direction: z.enum(["down", "right"]).optional(),
    from: z.string().max(100).optional(),
    to: z.string().max(100).optional(),
    label: z.string().max(200).optional(),
  })
  .strict();
export type CanvasToolInput = z.infer<typeof CanvasToolInput>;

/** What the `canvas` tool answers: words for the agent, and a picture when it asked for one. */
export interface CanvasToolResult {
  text: string;
  image?: { data: string; mimeType: "image/png" };
}

/**
 * A picture of a canvas the host draws offscreen: of everything in `nodes`, or framed on the `focus` layers and what is
 * inside them. One an agent looks at has room around it, on white; a copy for a person is tight, sharp, and clear
 * around the layers.
 */
export interface CanvasPictureRequest {
  canvasId: string;
  nodes: CanvasNode[];
  focus: string[];
  /** The typefaces the layers draw in, so the picture looks as the editor does. */
  fonts: CanvasFontData[];
  purpose: "look" | "copy";
}
