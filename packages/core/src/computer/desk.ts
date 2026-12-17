import type { OutlineLine } from "./outline.js";

/** The app and window a look read, or a step acted in. */
export interface Target {
  app: string;
  window?: string;
}

/** A window's controls as one read found them. A read the engine cut short holds only the first part of the window. */
export interface WindowRead {
  lines: OutlineLine[];
  complete: boolean;
}

/** Menubar snapshots and searches contain only refs from that surface. A rooted read alone does not identify the surface. */
type LookSource = "selector" | "owner" | "menubar";

const targetKey = (target: Target): string => `${target.app}\n${target.window ?? ""}`;

/** How many looks a conversation keeps short names for. Older refs are answered with "look again". */
const KEPT_LOOKS = 40;
const KEPT_OUTLINES = 8;

/** Short names shared across desks so a recreated desk cannot give an old ref a new meaning. */
export function* lookAliases(): Generator<string, never> {
  for (let index = 0; ; index++) {
    let name = "";
    for (let n = index; n >= 0; n = Math.floor(n / 26) - 1) name = String.fromCharCode(97 + (n % 26)) + name;
    yield name;
  }
}

/**
 * What one conversation has seen of the computer: the short name of each look, which gives its refs, and the last
 * read of each window, which the next look is compared with.
 */
export class Desk {
  private readonly looks = new Map<string, { id: string; target: Target; menubar: boolean }>();
  private readonly aliases = new Map<string, string>();
  private readonly reads = new Map<string, WindowRead>();

  constructor(private readonly names = lookAliases()) {}

  /** The short name for an engine snapshot, the same one each time it comes back. */
  alias(snapshotId: string, target: Target, source: LookSource = "selector"): string {
    const known = this.aliases.get(snapshotId);
    if (known) {
      // A rooted snapshot can identify the window of a ref first returned by an app-wide find.
      const look = this.looks.get(known)!;
      if (source !== "selector") look.target = target;
      if (source === "menubar") look.menubar = true;
      return known;
    }
    const alias = this.names.next().value;
    this.looks.set(alias, { id: snapshotId, target, menubar: source === "menubar" });
    this.aliases.set(snapshotId, alias);
    if (this.looks.size > KEPT_LOOKS) this.forgetOldest();
    return alias;
  }

  /** The engine's ref for one an agent sent: its own `@snapshot:eN`, or a short one such as `c12`. */
  engineRef(ref: string): string {
    if (ref.startsWith("@")) return ref;
    const match = /^([a-z]+)(\d+)$/.exec(ref);
    const look = match ? this.looks.get(match[1]!) : undefined;
    if (!match || !look) throw new Error(`No look gave the ref ${ref}. Look at the app again and use a ref from that result.`);
    return `@${look.id}:e${match[2]}`;
  }

  /** Where a ref's control is, when a look of this conversation gave it. */
  targetOf(ref: string): Target | null {
    return this.lookOf(ref)?.target ?? null;
  }

  isMenubarRef(ref: string): boolean {
    return this.lookOf(ref)?.menubar === true;
  }

  private lookOf(ref: string) {
    const alias = ref.startsWith("@") ? this.aliases.get(/^@([^:]+):/.exec(ref)?.[1] ?? "") : /^([a-z]+)\d+$/.exec(ref)?.[1];
    return alias ? this.looks.get(alias) : undefined;
  }

  lastRead(target: Target): WindowRead | null {
    return this.reads.get(targetKey(target)) ?? null;
  }

  keepRead(target: Target, { lines, complete }: WindowRead): void {
    const key = targetKey(target);
    this.reads.delete(key);
    this.reads.set(key, { lines, complete });
    if (this.reads.size > KEPT_OUTLINES) this.reads.delete(this.reads.keys().next().value!);
  }

  private forgetOldest(): void {
    const [alias, look] = this.looks.entries().next().value!;
    this.looks.delete(alias);
    this.aliases.delete(look.id);
  }
}
