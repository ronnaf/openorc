/** The tool Claude Code writes whole files with. */
export const CLAUDE_WRITE_TOOL = "Write";

/**
 * The path in what Claude Code's Write tool says once it made a file that was not there. Null when it wrote over a
 * file, failed, or said anything else.
 */
export function claudeCreatedFile(output: string): string | null {
  return /^File created successfully at: (.+?)(?: \(file state is current[^)]*\))?\s*$/s.exec(output)?.[1] ?? null;
}
