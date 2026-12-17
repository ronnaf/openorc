import { connectorName, connectorsAttachedTo, diagramOps, fromHtml, freeSpot, indexOnTop, newId, normalizeValue, styledRect, toHtml, topIndex, wordsPatch, type DocStore } from "@openorc/canvas";
import { parseCanvasLink, type CanvasNode, type CanvasNodePatch, type CanvasOp, type CanvasSummary, type CanvasToolInput, type CanvasToolResult } from "@openorc/protocol";
import type { Transport } from "../transport.js";
import type { CanvasPictures } from "./pictures.js";
import type { CanvasService } from "./service.js";

/** Where an agent's call comes from: its project, the thread it works in, and the conversation whose panel shows its canvas. */
export interface CanvasCaller {
  projectId: string;
  threadId: string | null;
  surface: string;
}

/** Past this much HTML, a read of a whole canvas lists its layers instead, to read one at a time. */
const READ_LIMIT = 40_000;
/** Past this much HTML, a write points to read for the ids inside what it added instead of giving them back. */
const ECHO_LIMIT = 8_000;
/** Room between layers an agent writes side by side. */
const SIDE_GAP = 80;

type Action = CanvasToolInput["action"];
type Run = (caller: CanvasCaller, input: CanvasToolInput) => Promise<CanvasToolResult> | CanvasToolResult;

/**
 * The `canvas` tool: what any agent does on its project's canvases. Agents write HTML and lists of boxes and links;
 * the canvas places, connects and cleans what they write, and their edits reach every window like a person's.
 */
export class CanvasAgent {
  private readonly actions: Record<Action, Run> = {
    list: (caller) => this.list(caller),
    create: (caller, input) => this.create(caller, input),
    read: (caller, input) => this.read(caller, input),
    write: (caller, input) => this.write(caller, input),
    update: (caller, input) => this.update(caller, input),
    delete: (caller, input) => this.remove(caller, input),
    diagram: (caller, input) => this.diagram(caller, input),
    connect: (caller, input) => this.connect(caller, input),
    picture: (caller, input) => this.picture(caller, input),
  };

  constructor(private readonly deps: { service: CanvasService; transport: Transport; pictures: CanvasPictures }) {}

  run(caller: CanvasCaller, input: CanvasToolInput): Promise<CanvasToolResult> {
    const call = linked(input);
    return Promise.resolve(this.actions[call.action](caller, call));
  }

  private list(caller: CanvasCaller): CanvasToolResult {
    const all = this.deps.service.list(caller.projectId);
    if (!all.length) return { text: "This project has no canvases yet. create makes one; write and diagram make one when there is none." };
    return { text: ["Canvases in this project, latest edited first:", ...all.map((canvas) => `- "${canvas.name}" (canvasId ${canvas.id})`)].join("\n") };
  }

  private create(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const canvas = this.deps.service.create(caller.projectId, input.name);
    this.show(caller, canvas);
    return { text: `Created "${canvas.name}" (canvasId ${canvas.id}). It is empty; write or diagram to draw on it.` };
  }

  private read(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const canvas = this.canvas(caller, input);
    const store = this.deps.service.store(canvas.id);
    if (input.id) return { text: layerText(store, this.layer(store, input.id)) };
    const roots = store.children(canvas.id);
    if (!roots.length) return { text: `"${canvas.name}" (canvasId ${canvas.id}) is empty.` };
    const html = toHtml(store, roots, { ids: true, placement: true, pretty: true });
    const body = html.length > READ_LIMIT ? outline(store, roots) : html;
    return {
      text: [`"${canvas.name}" (canvasId ${canvas.id}), ${store.size} layers. Top-level layers sit at their left and top on the canvas.`, body, connectorList(store)].filter(Boolean).join("\n\n"),
    };
  }

  private write(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const html = input.html?.trim();
    if (!html) throw new Error("write needs html.");
    return this.draw(caller, input, (canvas) => {
      const store = this.deps.service.store(canvas.id);
      const parentId = input.parentId ? this.layer(store, input.parentId).id : canvas.id;
      const read = fromHtml(html, parentId, { after: topIndex(store, parentId) });
      if (!read.roots.length) throw new Error("That html holds nothing a canvas keeps. Elements such as script and style are left out: write the elements to draw, with inline styles.");
      const nodes = parentId === canvas.id ? placeRoots(store, read.nodes, read.roots, input) : read.nodes;
      const change = this.deps.service.apply(
        canvas.id,
        nodes.map((node) => ({ op: "put", node })),
        { threadId: caller.threadId },
      );
      this.show(caller, canvas);
      const added = read.roots.filter((id) => change.touched.has(id));
      const lines = [`Added to "${canvas.name}":`, ...added.map((id) => describe(store, id)), idsInside(store, added), ...read.warnings.map((warning) => `Note: ${warning}`)];
      return { text: lines.filter(Boolean).join("\n") };
    });
  }

  private update(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const canvas = this.canvas(caller, input);
    const store = this.deps.service.store(canvas.id);
    const layer = this.layer(store, input.id ?? "");
    const ops = input.html?.trim() ? replaced(store, layer, input.html) : [{ op: "patch" as const, id: layer.id, patch: patchFrom(input, layer) }];
    const change = this.deps.service.apply(canvas.id, ops, { threadId: caller.threadId });
    if (!change.ops.length) return { text: `Nothing changed on ${layer.id}: give style, text, name or html that differ from what it has.` };
    return { text: `Updated:\n${describe(store, layer.id)}` };
  }

  private remove(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const canvas = this.canvas(caller, input);
    const store = this.deps.service.store(canvas.id);
    const ids = [...(input.ids ?? []), ...(input.id ? [input.id] : [])].filter((id) => store.has(id));
    if (!ids.length) throw new Error("delete needs ids of layers on the canvas.");
    const gone = new Set(ids.flatMap((id) => store.subtree(id)));
    const lines = connectorsAttachedTo(store.all(), gone).map((node) => node.id);
    const change = this.deps.service.apply(
      canvas.id,
      [...new Set([...ids, ...lines])].map((id) => ({ op: "remove", id })),
      { threadId: caller.threadId },
    );
    return { text: `Removed ${change.removed.size} layers, connectors to them included.` };
  }

  private diagram(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const boxes = input.boxes;
    if (!boxes?.length) throw new Error("diagram needs boxes.");
    return this.draw(caller, input, (canvas) => {
      const store = this.deps.service.store(canvas.id);
      const spot = freeSpot(store.all(), canvas.id);
      const diagram = diagramOps({
        canvasId: canvas.id,
        boxes,
        links: input.links ?? [],
        direction: input.direction ?? "down",
        origin: { x: input.x ?? spot.x, y: input.y ?? spot.y },
        after: topIndex(store, canvas.id),
      });
      this.deps.service.apply(canvas.id, diagram.ops, { threadId: caller.threadId });
      this.show(caller, canvas);
      const { x, y, width, height } = diagram.bounds;
      const ids = Object.entries(diagram.ids).map(([key, id]) => `- ${key}: ${id}`);
      return {
        text: [`Drew the diagram on "${canvas.name}" at (${x}, ${y}), ${width} by ${height}. Layer ids by box key:`, ...ids, ...diagram.warnings.map((warning) => `Note: ${warning}`)].join("\n"),
      };
    });
  }

  private connect(caller: CanvasCaller, input: CanvasToolInput): CanvasToolResult {
    const canvas = this.canvas(caller, input);
    const store = this.deps.service.store(canvas.id);
    const from = this.layer(store, input.from ?? "");
    const to = this.layer(store, input.to ?? "");
    if (from.id === to.id) throw new Error("connect joins two different layers.");
    const id = newId();
    const label = input.label?.trim();
    const node: CanvasNode = {
      id,
      type: "connector",
      parentId: canvas.id,
      index: indexOnTop(store, canvas.id),
      name: connectorName(label),
      style: {},
      ...(label ? { text: label } : {}),
      connector: { from: { id: from.id }, to: { id: to.id }, route: "elbow", start: "none", end: "arrow" },
    };
    this.deps.service.apply(canvas.id, [{ op: "put", node }], { threadId: caller.threadId });
    return { text: `Connected ${from.id} to ${to.id} with connector ${id}. It follows both layers when either moves.` };
  }

  private async picture(caller: CanvasCaller, input: CanvasToolInput): Promise<CanvasToolResult> {
    const canvas = this.canvas(caller, input);
    const store = this.deps.service.store(canvas.id);
    const focus = input.id ? this.layer(store, input.id).id : null;
    if (!store.size) return { text: `"${canvas.name}" is empty.` };
    const image = await this.deps.pictures.look(canvas.id, focus);
    return { text: focus ? `${describe(store, focus)}` : `"${canvas.name}" as it looks now.`, image };
  }

  /** The canvas a call names, which must be its project's. Without one, the project's only canvas. */
  private canvas(caller: CanvasCaller, input: CanvasToolInput): CanvasSummary {
    if (input.canvasId) {
      const canvas = this.deps.service.get(input.canvasId);
      if (canvas.projectId !== caller.projectId) throw new Error("That canvas belongs to another project.");
      return canvas;
    }
    const all = this.deps.service.list(caller.projectId);
    if (all.length === 1) return all[0]!;
    if (!all.length) throw new Error("This project has no canvases yet.");
    throw new Error(`Name the canvas with canvasId. This project has ${all.length}: ${all.map((canvas) => `"${canvas.name}" (${canvas.id})`).join(", ")}.`);
  }

  /**
   * Draws on the canvas a call names, or on a new one where the project has none. A new canvas is kept only when the
   * drawing works, so a call that fails leaves the project as it found it.
   */
  private draw(caller: CanvasCaller, input: CanvasToolInput, drawing: (canvas: CanvasSummary) => CanvasToolResult): CanvasToolResult {
    const made = !input.canvasId && !this.deps.service.list(caller.projectId).length ? this.deps.service.create(caller.projectId, input.name) : null;
    try {
      return drawing(made ?? this.canvas(caller, input));
    } catch (error) {
      if (made) this.deps.service.delete(made.id);
      throw error;
    }
  }

  private layer(store: DocStore, id: string): CanvasNode {
    const node = store.get(id);
    if (!node) throw new Error(`The canvas has no layer ${id || "without an id"}. read lists the layers with their ids.`);
    return node;
  }

  /** Shows the canvas in the conversation's panel. The window decides whether the panel itself opens. */
  private show(caller: CanvasCaller, canvas: CanvasSummary): void {
    this.deps.transport.push({ type: "canvas.panel", surface: caller.surface, canvasId: canvas.id, name: canvas.name });
  }
}

/**
 * Top-level layers an agent writes, placed: each at its own left and top when its style has them, and otherwise in a
 * row at x and y, or right of everything on the canvas.
 */
function placeRoots(store: DocStore, nodes: readonly CanvasNode[], roots: readonly string[], input: CanvasToolInput): CanvasNode[] {
  const spot = freeSpot(store.all(), store.rootId);
  const at = { x: input.x ?? spot.x, y: input.y ?? spot.y };
  const pinned = input.x !== undefined || input.y !== undefined;
  const rootSet = new Set(roots);
  return nodes.map((node) => {
    if (!rootSet.has(node.id)) return node;
    const placed = typeof node.style["left"] === "number" && typeof node.style["top"] === "number" && !pinned;
    if (placed) return node;
    const next = { ...node, style: { ...node.style, left: Math.round(at.x), top: Math.round(at.y) } };
    at.x += (styledRect(next)?.width ?? 0) + SIDE_GAP;
    return next;
  });
}

/** A call naming a layer by its link, as a person pastes one, reads as the canvas and the layer the link points at. */
function linked(input: CanvasToolInput): CanvasToolInput {
  const fromId = parseCanvasLink(input.id ?? "");
  const link = fromId ?? parseCanvasLink(input.canvasId ?? "");
  if (!link) return input;
  const { id, ...rest } = input;
  const layer = link.layerId ?? (fromId ? null : id);
  return { ...rest, canvasId: link.canvasId, ...(layer ? { id: layer } : {}) };
}

/** Ops that put new HTML in a layer's place: the same id, order and spot, so connectors stay attached. */
function replaced(store: DocStore, layer: CanvasNode, html: string): CanvasOp[] {
  const read = fromHtml(html, layer.parentId);
  if (read.roots.length !== 1) throw new Error("update's html replaces one layer, so it needs exactly one root element.");
  const root = read.roots[0]!;
  const keep = layer.parentId === store.rootId ? { left: layer.style["left"], top: layer.style["top"] } : {};
  const nodes = read.nodes.map((node): CanvasNode => {
    if (node.id === root) return { ...node, id: layer.id, index: layer.index, style: { ...pickDefined(keep), ...node.style } };
    return node.parentId === root ? { ...node, parentId: layer.id } : node;
  });
  return [...store.children(layer.id).map((id): CanvasOp => ({ op: "remove", id })), ...nodes.map((node): CanvasOp => ({ op: "put", node }))];
}

function patchFrom(input: CanvasToolInput, layer: CanvasNode): CanvasNodePatch {
  const patch: CanvasNodePatch = {};
  if (input.style) patch.style = Object.fromEntries(Object.entries(input.style).map(([property, value]) => [property, value.trim() ? normalizeValue(property, value.trim()) : null]));
  if (input.text !== undefined) Object.assign(patch, wordsPatch(layer, input.text), { spans: null });
  if (input.label !== undefined) Object.assign(patch, wordsPatch(layer, input.label.trim() || null));
  if (input.name?.trim()) patch.name = input.name.trim();
  return patch;
}

function pickDefined(values: Record<string, string | number | undefined>): Record<string, string | number> {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string | number] => entry[1] !== undefined));
}

function describe(store: DocStore, id: string): string {
  const node = store.get(id);
  if (!node) return `- ${id} (gone)`;
  const rect = node.parentId === store.rootId ? styledRect(node) : null;
  const where = rect ? ` at (${Math.round(rect.x)}, ${Math.round(rect.y)})` : "";
  return `- ${node.id} "${node.name}", ${node.type}${where}`;
}

/** The ids of the layers inside what a write added, as its HTML with data-id on every element, so they need no read. */
function idsInside(store: DocStore, roots: readonly string[]): string {
  if (!roots.some((id) => store.children(id).length)) return "";
  const html = toHtml(store, roots, { ids: true, pretty: true });
  return html.length > ECHO_LIMIT ? "Read a layer by its id for the ids of the layers inside it." : `\nAs written, with every layer's id:\n${html}`;
}

function layerText(store: DocStore, node: CanvasNode): string {
  if (node.type === "connector") return connectorLine(store, node);
  return [describe(store, node.id), toHtml(store, [node.id], { ids: true, placement: true, pretty: true })].join("\n\n");
}

/** The canvas's top-level layers by name and place, for a canvas too large to read whole. */
function outline(store: DocStore, roots: readonly string[]): string {
  const lines = roots
    .map((id) => store.get(id)!)
    .filter((node) => node.type !== "connector")
    .map((node) => `${describe(store, node.id)}, ${store.subtree(node.id).length - 1} layers inside`);
  return ["The canvas is too large to show whole. Its top-level layers; read one by id for its HTML:", ...lines].join("\n");
}

function connectorList(store: DocStore): string {
  const lines = store
    .children(store.rootId)
    .map((id) => store.get(id)!)
    .filter((node) => node.type === "connector")
    .map((node) => connectorLine(store, node));
  return lines.length ? ["Connectors:", ...lines].join("\n") : "";
}

function connectorLine(store: DocStore, node: CanvasNode): string {
  const end = (value: NonNullable<CanvasNode["connector"]>["from"]) => ("id" in value ? `${value.id} "${store.get(value.id)?.name ?? "gone"}"` : `(${value.x}, ${value.y})`);
  const label = node.text ? ` labelled "${node.text}"` : "";
  return `- ${node.id}: ${end(node.connector!.from)} to ${end(node.connector!.to)}${label}`;
}
