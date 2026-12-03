export function threadFoldIds(saved: readonly string[]): string[] {
  return [...new Set(saved.filter((key) => /^thread-(open|closed):/.test(key)).map((key) => key.slice(key.indexOf(":") + 1)))];
}

/** The saved folds without those of threads that are gone: their own tree's, and their subagents' label's. */
export function pruneThreadFolds(saved: readonly string[], missing: ReadonlySet<string>): string[] {
  return saved.filter((key) => !/^(thread-(open|closed)|subagents-open):/.test(key) || !missing.has(key.slice(key.indexOf(":") + 1)));
}
