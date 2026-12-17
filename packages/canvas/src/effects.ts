import type { CanvasNode, CanvasNodePatch, CanvasOp } from "@openorc/protocol";
import { isNestedField, nestedFields } from "./model.js";
import { sameData } from "./same.js";
import type { Change, DocStore } from "./store.js";

/** A layer as some changes found it and left it; null where it did not exist. */
export interface NodeEffect {
  readonly before: CanvasNode | null;
  readonly after: CanvasNode | null;
}

/** Fields a patch never names as a whole: the id, and the fields patches merge key by key. */
const fixed = new Set<string>(["id", ...nestedFields]);
/** Where a layer sits. A revert moves it back as one, or leaves it where it is. */
const placeKeys = new Set(["parentId", "index"]);

/**
 * The net effect of changes to one canvas: each layer as it was before them and as the last left it, so a drag of 200
 * moves holds one pair per layer. Only what the changes themselves wrote differs between the two. `revert` is the one rule that takes changes back, for undo and redo alike.
 */
export class Effect {
  private readonly nodes = new Map<string, NodeEffect>();

  static of(change: Change): Effect {
    const effect = new Effect();
    effect.record(change);
    return effect;
  }

  /**
   * Folds a later change in: layers it touched take its after. Their before stays as the first change found them, but
   * for what someone else wrote between the changes, which is no part of this effect and so counts as found that way.
   */
  record(change: Change): void {
    for (const [id, after] of change.after) {
      const known = this.nodes.get(id);
      const found = change.before.get(id) ?? null;
      const before = known ? withOthers(known, found) : found;
      if (!before && !after) this.nodes.delete(id);
      else this.nodes.set(id, { before, after });
    }
  }

  /** It leaves every layer as it found it. */
  get empty(): boolean {
    for (const { before, after } of this.nodes.values()) if (!sameData(before, after)) return false;
    return true;
  }

  get(id: string): NodeEffect | undefined {
    return this.nodes.get(id);
  }

  /**
   * The ops that take this effect back on `store` as it is now. What the changes did wins over anything done since:
   * every property they changed goes back to its value from before them, a layer they made goes with whatever is
   * inside it now, and a layer they removed comes back. A layer gone since is skipped, as is a move back into a parent
   * that is gone. Restores come first, parents before children, then patches, then removals. Applies nothing.
   */
  revert(store: DocStore): CanvasOp[] {
    const { restores, back } = this.restores(store);
    const patches: CanvasOp[] = [];
    const places: { depth: number; op: CanvasOp }[] = [];
    const made: string[] = [];
    for (const [id, { before, after }] of this.nodes) {
      const now = store.get(id);
      if (!before) {
        if (after && now) made.push(id);
        continue;
      }
      if (!now) continue;
      const { patch, place } = undoPatch(before, after, now);
      if (patch) patches.push({ op: "patch", id, patch });
      if (place && (place.parentId === store.rootId || store.has(place.parentId!) || back.has(place.parentId!)))
        places.push({ depth: this.depthOf(before, store), op: { op: "patch", id, patch: place } });
    }
    // Shallow moves first, so an outer layer is back in place before an inner one moves into it.
    places.sort((a, b) => a.depth - b.depth);
    return [...restores, ...patches, ...places.map((item) => item.op), ...removals(store, made)];
  }

  /** Puts for layers the changes removed that are still gone, parents before children. */
  private restores(store: DocStore): { restores: CanvasOp[]; back: Set<string> } {
    const restores: CanvasOp[] = [];
    const back = new Set<string>();
    const waiting = new Map<string, CanvasNode>();
    for (const [id, { before, after }] of this.nodes) if (before && !after && !store.has(id)) waiting.set(id, before);
    const restore = (id: string, node: CanvasNode, seen: Set<string>): boolean => {
      if (back.has(id)) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const parent = node.parentId;
      const placed = parent === store.rootId || store.has(parent) || (waiting.has(parent) && restore(parent, waiting.get(parent)!, seen));
      if (!placed) return false;
      restores.push({ op: "put", node });
      back.add(id);
      return true;
    };
    for (const [id, node] of waiting) restore(id, node, new Set());
    return { restores, back };
  }

  /** How deep a layer sat before the changes, counting through layers as they were then. */
  private depthOf(node: CanvasNode, store: DocStore): number {
    let depth = 0;
    const seen = new Set<string>();
    for (let parentId = node.parentId; parentId !== store.rootId && !seen.has(parentId); depth++) {
      seen.add(parentId);
      const parent = this.nodes.get(parentId)?.before ?? store.get(parentId);
      if (!parent) break;
      parentId = parent.parentId;
    }
    return depth;
  }
}

/**
 * A layer as it was before some changes, with what others have done to it since the last of them, where `found` is how
 * the next change found it. A key the changes had left alone that holds something else now was written by someone
 * else, so it takes their value: a revert then leaves it as they set it.
 */
function withOthers({ before, after }: NodeEffect, found: CanvasNode | null): CanvasNode | null {
  if (!before || !after || !found) return before;
  const was = before as unknown as Record<string, unknown>;
  const left = after as unknown as Record<string, unknown>;
  const now = found as unknown as Record<string, unknown>;
  const next: Record<string, unknown> = { ...before };
  for (const key of new Set([...Object.keys(left), ...Object.keys(now)])) {
    if (key === "id") continue;
    if (isNestedField(key)) next[key] = othersKeys(was[key] as Flat | undefined, left[key] as Flat | undefined, now[key] as Flat | undefined);
    else if (sameData(was[key], left[key]) && !sameData(left[key], now[key])) next[key] = now[key];
    if (next[key] === undefined) delete next[key];
  }
  return next as unknown as CanvasNode;
}

type Flat = Record<string, unknown>;

/** The same for a field patches merge key by key, such as style. */
function othersKeys(was: Flat | undefined, left: Flat = {}, now: Flat = {}): Flat | undefined {
  const mine = was ?? {};
  const theirs = [...new Set([...Object.keys(left), ...Object.keys(now)])].filter((key) => mine[key] === left[key] && left[key] !== now[key]);
  if (!theirs.length) return was;
  const next = { ...mine };
  for (const key of theirs) {
    if (now[key] === undefined) delete next[key];
    else next[key] = now[key];
  }
  return next;
}

/** Removals for layers the changes made, leaving out those inside another layer being removed. */
function removals(store: DocStore, made: readonly string[]): CanvasOp[] {
  const removing = new Set(made);
  const insideRemoved = (id: string) => {
    for (let parent = store.get(store.get(id)!.parentId); parent; parent = store.get(parent.parentId)) if (removing.has(parent.id)) return true;
    return false;
  };
  return made.filter((id) => !insideRemoved(id)).map((id) => ({ op: "remove", id }));
}

/**
 * The patch that puts back every key a change took `before` to `after`, where `now` no longer holds the value from
 * before. Where the layer sits comes apart from the rest. A layer the change removed counts as changed in every key.
 */
function undoPatch(before: CanvasNode, after: CanvasNode | null, now: CanvasNode): { patch: CanvasNodePatch | null; place: CanvasNodePatch | null } {
  const patch: Record<string, unknown> = { ...fieldChanges(before, after, now), ...nestedChanges(before, after, now) };
  const changedPlace = after === null || before.parentId !== after.parentId || before.index !== after.index;
  const place = changedPlace && (before.parentId !== now.parentId || before.index !== now.index) ? { parentId: before.parentId, index: before.index } : null;
  return { patch: Object.keys(patch).length ? (patch as CanvasNodePatch) : null, place };
}

function fieldChanges(before: CanvasNode, after: CanvasNode | null, now: CanvasNode): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const was = before as unknown as Record<string, unknown>;
  const became = (after ?? {}) as Record<string, unknown>;
  const current = now as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(was), ...Object.keys(became), ...Object.keys(current)])) {
    if (fixed.has(key) || placeKeys.has(key)) continue;
    if (after !== null && sameData(was[key], became[key])) continue;
    if (!sameData(was[key], current[key])) patch[key] = was[key] ?? null;
  }
  return patch;
}

function nestedChanges(before: CanvasNode, after: CanvasNode | null, now: CanvasNode): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const nested of nestedFields) {
    const wasNested: Record<string, unknown> = before[nested] ?? {};
    const becameNested: Record<string, unknown> = after ? (after[nested] ?? {}) : {};
    const currentNested: Record<string, unknown> = now[nested] ?? {};
    const keys = new Set([...Object.keys(wasNested), ...Object.keys(becameNested), ...(after ? [] : Object.keys(currentNested))]);
    const changes: Record<string, unknown> = {};
    for (const key of keys) {
      if (after !== null && wasNested[key] === becameNested[key]) continue;
      if (wasNested[key] !== currentNested[key]) changes[key] = wasNested[key] ?? null;
    }
    if (Object.keys(changes).length) patch[nested] = changes;
  }
  return patch;
}
