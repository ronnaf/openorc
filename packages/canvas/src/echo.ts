import type { CanvasNodePatch, CanvasOp } from "@openorc/protocol";
import { isNestedField, opTarget } from "./model.js";

/**
 * A window's edits on their way to the core. The core echoes each edit back to every window, in the order it applied
 * everything, so a window whose edit raced someone else's ends where the core does: every op is an explicit value, so
 * applying the echo after what the core applied first converges. Edits sent since the echoed one still wait, and what
 * they write is left out of the echo, so a drag never jumps back to an earlier pointer position while its newer moves
 * are on their way.
 */
export class Outbox {
  private waiting: { seq: number; ops: readonly CanvasOp[] }[] = [];
  private nextSeq = 1;

  /** Notes an edit sent to the core and returns its number. */
  sent(ops: readonly CanvasOp[]): number {
    const seq = this.nextSeq++;
    this.waiting.push({ seq, ops });
    return seq;
  }

  /** The core applied edit `seq` and echoed what took effect. Returns what of it to apply here. */
  echoed(seq: number, ops: readonly CanvasOp[]): CanvasOp[] {
    this.settled(seq);
    return this.unshadowed(ops);
  }

  /** Someone else's edit: what of it to apply here without undoing edits of this window still on their way. */
  unshadowed(ops: readonly CanvasOp[]): CanvasOp[] {
    return withoutLater(
      ops,
      this.waiting.flatMap((edit) => edit.ops),
    );
  }

  /** The core is done with edit `seq` and every edit before it, echoed or not, such as one that changed nothing there or failed. */
  settled(seq: number): void {
    this.waiting = this.waiting.filter((edit) => edit.seq > seq);
  }

  /** Edits still on their way. */
  get size(): number {
    return this.waiting.length;
  }
}

/** `ops` without what `later` writes again: a patch loses the keys a later op sets, a put or remove goes when a later one replaces it. */
export function withoutLater(ops: readonly CanvasOp[], later: readonly CanvasOp[]): CanvasOp[] {
  if (!later.length) return [...ops];
  const replaced = new Set<string>();
  const keys = new Map<string, Set<string>>();
  for (const op of later) {
    if (op.op !== "patch") {
      replaced.add(opTarget(op));
      continue;
    }
    let set = keys.get(op.id);
    if (!set) keys.set(op.id, (set = new Set()));
    for (const key of patchKeys(op.patch)) set.add(key);
  }
  return ops.flatMap((op) => kept(op, replaced, keys, later));
}

function kept(op: CanvasOp, replaced: ReadonlySet<string>, keys: ReadonlyMap<string, Set<string>>, later: readonly CanvasOp[]): CanvasOp[] {
  const id = opTarget(op);
  if (replaced.has(id)) return [];
  const written = keys.get(id);
  if (op.op === "patch" && written) {
    const patch = trimPatch(op.patch, written);
    return patch ? [{ op: "patch", id, patch }] : [];
  }
  // A put lands under the later patches of its layer, which then apply again on top.
  if (op.op === "put" && written) return [op, ...later.filter((next) => next.op === "patch" && next.id === id)];
  return [op];
}

/** "name", "style.color", "attrs.alt": the keys a patch writes. */
export function patchKeys(patch: CanvasNodePatch): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isNestedField(key)) for (const name of Object.keys(value as object)) keys.push(`${key}.${name}`);
    else keys.push(key);
  }
  return keys;
}

function trimPatch(patch: CanvasNodePatch, drop: ReadonlySet<string>): CanvasNodePatch | null {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isNestedField(key)) {
      const left = Object.entries(value as Record<string, unknown>).filter(([name]) => !drop.has(`${key}.${name}`));
      if (left.length) out[key] = Object.fromEntries(left);
    } else if (!drop.has(key)) out[key] = value;
  }
  return Object.keys(out).length ? (out as CanvasNodePatch) : null;
}
