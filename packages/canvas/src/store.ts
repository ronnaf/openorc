import type { CanvasNode, CanvasNodePatch, CanvasOp } from "@openorc/protocol";
import { applyPatch, invertPatch, isNestedField } from "./model.js";
import { sameData } from "./same.js";

export interface Change {
  /** The ops that took effect, in order. Ops that could not apply are left out. */
  ops: readonly CanvasOp[];
  /** Ops that undo this change when applied in order. */
  inverse: readonly CanvasOp[];
  /** Layers written or removed, descendants of removed layers included. */
  touched: ReadonlySet<string>;
  removed: ReadonlySet<string>;
  /** Each touched layer as this apply found it, or null when it did not exist. */
  before: ReadonlyMap<string, CanvasNode | null>;
  /** Each touched layer as this apply left it, or null when it is gone. */
  after: ReadonlyMap<string, CanvasNode | null>;
  origin: string | undefined;
}

type Listener = () => void;

/** What one apply builds up as its ops take effect. */
interface Pass {
  applied: CanvasOp[];
  inverse: CanvasOp[];
  touched: Set<string>;
  removed: Set<string>;
  parents: Set<string>;
  found: Map<string, CanvasNode | null>;
}

/**
 * One canvas's layers, kept normalized. Every edit is a list of ops; applying them returns the ops that undo them.
 * Views subscribe per layer or per child list, so an edit re-renders only what it touched.
 */
export class DocStore {
  private readonly nodes = new Map<string, CanvasNode>();
  private readonly childSets = new Map<string, Set<string>>();
  private readonly sorted = new Map<string, readonly string[]>();
  private readonly keyed = new Map<string, Set<Listener>>();
  private readonly changeListeners = new Set<(change: Change) => void>();

  constructor(
    /** The canvas id. Layers placed directly on the canvas use it as their parent. */
    readonly rootId: string,
    nodes: Iterable<CanvasNode> = [],
  ) {
    for (const node of nodes) {
      this.nodes.set(node.id, node);
      this.attach(node);
    }
  }

  get(id: string): CanvasNode | undefined {
    return this.nodes.get(id);
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  get size(): number {
    return this.nodes.size;
  }

  all(): IterableIterator<CanvasNode> {
    return this.nodes.values();
  }

  /** Child ids in paint order. The array is stable until the child list changes. */
  children(parentId: string): readonly string[] {
    let list = this.sorted.get(parentId);
    if (!list) {
      const ids = [...(this.childSets.get(parentId) ?? [])];
      ids.sort((a, b) => compareOrder(this.nodes.get(a)!, this.nodes.get(b)!));
      list = Object.freeze(ids);
      this.sorted.set(parentId, list);
    }
    return list;
  }

  /** True when `id` sits somewhere below `ancestorId`. */
  isInside(id: string, ancestorId: string): boolean {
    let current = this.nodes.get(id);
    while (current) {
      if (current.parentId === ancestorId) return true;
      current = this.nodes.get(current.parentId);
    }
    return false;
  }

  /** The layer and everything inside it, parents before children. */
  subtree(id: string): string[] {
    const out: string[] = [];
    const visit = (nodeId: string) => {
      out.push(nodeId);
      for (const child of this.children(nodeId)) visit(child);
    };
    if (this.nodes.has(id)) visit(id);
    return out;
  }

  private applyOp(op: CanvasOp, pass: Pass): boolean {
    if (op.op === "put") return this.put(op.node, pass);
    if (op.op === "patch") return this.patch(op.id, op.patch, pass);
    return this.remove(op.id, pass);
  }

  /** Applies ops in order. Ops that would change nothing, nest a layer in itself, or patch or remove a missing layer are left out. */
  apply(ops: readonly CanvasOp[], origin?: string): Change {
    const pass: Pass = { applied: [], inverse: [], touched: new Set(), removed: new Set(), parents: new Set(), found: new Map() };
    for (const op of ops) {
      if (this.applyOp(op, pass)) pass.applied.push(op);
    }
    pass.inverse.reverse();
    const after = new Map<string, CanvasNode | null>();
    for (const id of pass.touched) after.set(id, this.nodes.get(id) ?? null);
    const change: Change = { ops: pass.applied, inverse: pass.inverse, touched: pass.touched, removed: pass.removed, before: pass.found, after, origin };
    if (pass.applied.length) this.notify(change, pass.parents);
    return change;
  }

  /** Notified once per apply that changed something. */
  onChange(listener: (change: Change) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  subscribeNode(id: string, listener: Listener): () => void {
    return this.listen(`n:${id}`, listener);
  }

  subscribeChildren(parentId: string, listener: Listener): () => void {
    return this.listen(`c:${parentId}`, listener);
  }

  private put(node: CanvasNode, pass: Pass): boolean {
    if (this.wouldCycle(node.id, node.parentId)) return false;
    const before = this.nodes.get(node.id);
    // A put that changes nothing, such as a window's own edit coming back from the core, is left out.
    if (before && sameData(before, node)) return false;
    this.touch(node.id, before, pass);
    this.write(node, before, pass.parents);
    pass.inverse.push(before ? { op: "put", node: before } : { op: "remove", id: node.id });
    pass.removed.delete(node.id);
    return true;
  }

  private patch(id: string, patch: CanvasNodePatch, pass: Pass): boolean {
    const before = this.nodes.get(id);
    if (!before || !patchChanges(before, patch)) return false;
    if (patch.parentId !== undefined && patch.parentId !== before.parentId && this.wouldCycle(id, patch.parentId)) return false;
    this.touch(id, before, pass);
    this.write(applyPatch(before, patch), before, pass.parents);
    pass.inverse.push({ op: "patch", id, patch: invertPatch(before, patch) });
    return true;
  }

  private remove(id: string, pass: Pass): boolean {
    if (!this.nodes.has(id)) return false;
    // Children first, so the reversed inverse restores parents before children.
    for (const each of this.subtree(id).reverse()) {
      const node = this.nodes.get(each)!;
      this.touch(each, node, pass);
      this.nodes.delete(each);
      this.detach(node, pass.parents);
      this.childSets.delete(each);
      this.sorted.delete(each);
      pass.inverse.push({ op: "put", node });
      pass.removed.add(each);
    }
    return true;
  }

  private touch(id: string, node: CanvasNode | undefined, pass: Pass): void {
    if (!pass.found.has(id)) pass.found.set(id, node ?? null);
    pass.touched.add(id);
  }

  private wouldCycle(id: string, parentId: string): boolean {
    return parentId === id || this.isInside(parentId, id);
  }

  private write(next: CanvasNode, before: CanvasNode | undefined, parents: Set<string>): void {
    this.nodes.set(next.id, next);
    if (before && before.parentId === next.parentId) {
      if (before.index !== next.index) this.invalidate(next.parentId, parents);
      return;
    }
    if (before) this.detach(before, parents);
    this.attach(next, parents);
  }

  private attach(node: CanvasNode, parents?: Set<string>): void {
    let set = this.childSets.get(node.parentId);
    if (!set) this.childSets.set(node.parentId, (set = new Set()));
    set.add(node.id);
    this.invalidate(node.parentId, parents);
  }

  private detach(node: CanvasNode, parents: Set<string>): void {
    this.childSets.get(node.parentId)?.delete(node.id);
    this.invalidate(node.parentId, parents);
  }

  private invalidate(parentId: string, parents?: Set<string>): void {
    this.sorted.delete(parentId);
    parents?.add(parentId);
  }

  private listen(key: string, listener: Listener): () => void {
    let set = this.keyed.get(key);
    if (!set) this.keyed.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.keyed.delete(key);
    };
  }

  private notify(change: Change, parents: Set<string>): void {
    const fire = (key: string) => this.keyed.get(key)?.forEach((listener) => listener());
    for (const id of change.touched) fire(`n:${id}`);
    for (const id of parents) fire(`c:${id}`);
    for (const listener of this.changeListeners) listener(change);
  }
}

/** Whether a patch would change a layer at all. */
export function patchChanges(node: CanvasNode, patch: CanvasNodePatch): boolean {
  const current = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const changes = isNestedField(key) ? nestedChanges((current[key] ?? {}) as Record<string, unknown>, value as Record<string, unknown>) : fieldChanges(current[key], value);
    if (changes) return true;
  }
  return false;
}

function nestedChanges(nested: Record<string, unknown>, values: Record<string, unknown>): boolean {
  for (const [name, item] of Object.entries(values)) {
    if (item === undefined) continue;
    if (item === null ? nested[name] !== undefined : nested[name] !== item) return true;
  }
  return false;
}

function fieldChanges(current: unknown, value: unknown): boolean {
  return value === null ? current !== undefined : !sameData(current, value);
}

/** Sibling order. Fractional keys compare by code unit, never by locale. Equal keys fall back to id so order is deterministic. */
export function compareOrder(a: CanvasNode, b: CanvasNode): number {
  if (a.index !== b.index) return a.index < b.index ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}
