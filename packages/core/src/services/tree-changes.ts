import { git, workspaceTransfer } from "@openorc/git";
import type { TurnFileChanges } from "@openorc/protocol";

const TREE_SHA = /^[a-f0-9]{40,64}$/;

/** Per-file counts and, on request, the patch between two immutable trees. Never reads the working directory. */
export async function treeChanges(rootPath: string, base: string, tree: string, options: { paths?: string[]; includePatch?: boolean } = {}): Promise<TurnFileChanges> {
  if (!TREE_SHA.test(base) || !TREE_SHA.test(tree)) throw new Error("The original comparison checkpoint is unavailable.");
  const args = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, tree];
  const pathspec = options.paths?.length ? ["--", ...options.paths] : [];
  const exec = { maxBuffer: 8 * 1024 * 1024, timeoutMs: 15000 };
  const stat = await git(rootPath, [...args, "--numstat", "-z", ...pathspec], exec);
  const files = stat.stdout
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...path] = line.split("\t");
      return { path: path.join("\t"), added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) };
    });
  const patch = options.includePatch ? (await git(rootPath, [...args, "--patch", ...pathspec], exec)).stdout : null;
  return { files, patch };
}

/**
 * What restoring the checkpoint `tree` over the files now, `current`, leaves: the checkpoint's tree, or with `only`, the
 * files now with just those files as the checkpoint has them, or gone where it has none.
 */
export async function restoredTree(cwd: string, current: string, tree: string, only?: readonly string[]): Promise<string> {
  if (!only) return tree;
  const files = new Set(only);
  const entries = (await workspaceTransfer.treeDelta(cwd, current, tree)).filter((entry) => files.has(entry.path));
  return entries.length ? workspaceTransfer.overlayTree(cwd, current, entries) : current;
}
