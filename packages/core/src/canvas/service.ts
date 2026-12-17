import { randomUUID } from "node:crypto";
import { canvases, projects, type Db } from "@openorc/db";
import { cleanOps, DocStore, type Change } from "@openorc/canvas";
import { CANVAS_FULL, CANVAS_GONE, CANVAS_LIMITS, type CanvasDocument, type CanvasNode, type CanvasOp, type CanvasSummary } from "@openorc/protocol";
import type { Transport } from "../transport.js";

/** Edits within this long of each other are saved together. */
const SAVE_DELAY_MS = 250;

/** Who made an edit: a window's open copy and its edit's number, or an agent working in a thread. */
export type CanvasAuthor = { client: string; seq: number } | { threadId: string | null };

interface Open {
  store: DocStore;
  /** Layers changed since the last save: each as it stands, or null once removed. */
  unsaved: Map<string, CanvasNode | null>;
  timer: NodeJS.Timeout | null;
}

/**
 * The project's canvases, and the one copy of each open canvas that every window and agent edits. Edits apply here in
 * one order and go out to every window as they took effect, so everyone converges on the same canvas; they reach the
 * database shortly after, a batch at a time.
 */
export class CanvasService {
  private readonly open = new Map<string, Open>();

  constructor(private readonly deps: { db: Db; transport: Transport }) {}

  list(projectId: string): CanvasSummary[] {
    return canvases.list(this.deps.db, projectId);
  }

  get(canvasId: string): CanvasSummary {
    const canvas = canvases.get(this.deps.db, canvasId);
    if (!canvas) throw new Error(CANVAS_GONE);
    return canvas;
  }

  create(projectId: string, name?: string, id: string = randomUUID()): CanvasSummary {
    if (!projects.get(this.deps.db, projectId)) throw new Error("This project is no longer available.");
    const canvas = canvases.create(this.deps.db, projectId, name?.trim() || this.nextName(projectId), id);
    this.changed();
    return canvas;
  }

  rename(canvasId: string, name: string): CanvasSummary {
    this.get(canvasId);
    canvases.rename(this.deps.db, canvasId, name.trim());
    this.changed();
    return this.get(canvasId);
  }

  delete(canvasId: string): void {
    const open = this.open.get(canvasId);
    if (open?.timer) clearTimeout(open.timer);
    this.open.delete(canvasId);
    canvases.remove(this.deps.db, canvasId);
    this.changed();
  }

  /** The canvas as it stands, for a window opening it. Its edits from then on come as `canvas.change` pushes. */
  document(canvasId: string): CanvasDocument {
    const canvas = this.get(canvasId);
    return { canvas, nodes: [...this.store(canvasId).all()] };
  }

  /** The canvas's layers, read-only. */
  store(canvasId: string): DocStore {
    return this.opened(canvasId).store;
  }

  /**
   * Applies an edit and tells every window what took effect. Layers are cleaned first, whoever wrote them; ops that
   * would put a layer under one the canvas does not have, or a connector inside a layer, are left out.
   */
  apply(canvasId: string, ops: readonly CanvasOp[], author: CanvasAuthor): Change {
    this.get(canvasId);
    const open = this.opened(canvasId);
    const change = open.store.apply(placeable(open.store, cleanOps(ops)));
    if (open.store.size > CANVAS_LIMITS.layers) {
      open.store.apply(change.inverse);
      throw new Error(CANVAS_FULL);
    }
    for (const id of change.touched) open.unsaved.set(id, open.store.get(id) ?? null);
    if (change.ops.length) this.saveSoon(canvasId, open);
    const from = "client" in author ? { client: author.client, seq: author.seq, threadId: null } : { client: null, seq: null, threadId: author.threadId };
    // A window's own edit is always answered, even when nothing took effect, so it stops waiting for it.
    if (change.ops.length || "client" in author) this.deps.transport.push({ type: "canvas.change", canvasId, ...from, ops: [...change.ops] });
    return change;
  }

  /** Writes every canvas's unsaved edits now. */
  flush(): void {
    for (const [canvasId, open] of this.open) this.save(canvasId, open);
  }

  close(): void {
    this.flush();
    this.open.clear();
  }

  /** The canvases' list changed for windows showing it. */
  changed(): void {
    this.deps.transport.push({ type: "invalidate", keys: ["canvases"] });
  }

  private opened(canvasId: string): Open {
    let open = this.open.get(canvasId);
    if (!open) {
      open = { store: new DocStore(canvasId, canvases.nodes(this.deps.db, canvasId)), unsaved: new Map(), timer: null };
      this.open.set(canvasId, open);
    }
    return open;
  }

  private saveSoon(canvasId: string, open: Open): void {
    open.timer ??= setTimeout(() => this.save(canvasId, open), SAVE_DELAY_MS);
  }

  private save(canvasId: string, open: Open): void {
    if (open.timer) clearTimeout(open.timer);
    open.timer = null;
    if (!open.unsaved.size || this.open.get(canvasId) !== open) return;
    const written: CanvasNode[] = [];
    const removed: string[] = [];
    for (const [id, node] of open.unsaved) {
      if (node) written.push(node);
      else removed.push(id);
    }
    open.unsaved.clear();
    canvases.save(this.deps.db, canvasId, written, removed);
  }

  private nextName(projectId: string): string {
    const names = new Set(this.list(projectId).map((canvas) => canvas.name));
    for (let number = 1; ; number++) {
      const name = number === 1 ? "Untitled canvas" : `Untitled canvas ${number}`;
      if (!names.has(name)) return name;
    }
  }
}

/** Ops whose layers would land somewhere the canvas has: under the canvas or a layer it holds, connectors on the canvas itself. */
function placeable(store: DocStore, ops: readonly CanvasOp[]): CanvasOp[] {
  const placed = new Set<string>();
  const exists = (id: string) => id === store.rootId || placed.has(id) || store.has(id);
  return ops.flatMap((op): CanvasOp[] => {
    if (op.op === "put") {
      if (op.node.type === "connector" ? op.node.parentId !== store.rootId : !exists(op.node.parentId)) return [];
      placed.add(op.node.id);
      return [op];
    }
    if (op.op === "patch" && op.patch.parentId !== undefined) {
      const connector = (store.get(op.id)?.type ?? op.patch.type) === "connector";
      if (connector || !exists(op.patch.parentId)) return [];
    }
    return [op];
  });
}
