import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeFilesBefore, type FileBefore } from "./file-history.js";

/** A Claude config folder that Claude Code 2.1.340 wrote with file checkpointing on: see test-fixtures/README.md. */
const folder = path.join(import.meta.dirname, "test-fixtures", "file-history");
const original = { folder, sessionId: "33333333-3333-4333-8333-333333333331" };
const forked = { folder, sessionId: "33333333-3333-4333-8333-333333333332" };
const cwd = "/fixture/proj";
const readme = "/fixture/proj/README.md";
const notes = "/fixture/outside/notes.txt";
const written = "/fixture/outside/written.txt";

const folders: string[] = [];
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

/** Each file as it goes back: its backup's text, or null for a file that goes away. */
function contents(files: FileBefore[] | null): Record<string, string | null> | null {
  return files && Object.fromEntries(files.map((file) => [file.path, file.backup && readFileSync(file.backup, "utf8")]));
}

describe("Claude's files before a message", () => {
  it("puts a file Claude first edited after the message back as it was, and takes away one it created", async () => {
    expect(contents(await claudeFilesBefore({ sessions: [original], messageId: "m1", cwd, paths: [notes, written] }))).toEqual({ [notes]: "notes\n", [written]: null });
  });

  it("puts a file back as the message's snapshot has it, and one first edited in the newest turn as it was before", async () => {
    expect(contents(await claudeFilesBefore({ sessions: [original], messageId: "m3", cwd, paths: [readme, notes, written] }))).toEqual({
      [readme]: "# Fixture\ninside-1\n",
      [notes]: "notes\noutside-edit\n",
      [written]: null,
    });
  });

  it("reads the message's own session first, then the sessions the conversation went on in", async () => {
    expect(contents(await claudeFilesBefore({ sessions: [original, forked], messageId: "m2", cwd, paths: [notes] }))).toEqual({ [notes]: "notes\n" });
    expect(contents(await claudeFilesBefore({ sessions: [forked], messageId: "f1", cwd, paths: [notes] }))).toEqual({ [notes]: "notes\noutside-edit\n" });
  });

  it("leaves out a file Claude kept nothing of, or whose backup is gone", async () => {
    const moved = mkdtempSync(path.join(tmpdir(), "openorc-file-history-"));
    folders.push(moved);
    cpSync(path.join(folder, "projects"), path.join(moved, "projects"), { recursive: true });

    expect(await claudeFilesBefore({ sessions: [original], messageId: "m1", cwd, paths: ["/fixture/outside/other.txt"] })).toEqual([]);
    expect(contents(await claudeFilesBefore({ sessions: [{ ...original, folder: moved }], messageId: "m1", cwd, paths: [notes, written] }))).toEqual({ [written]: null });
  });

  it("says nothing for a message Claude took no snapshot at, as before file checkpointing was on", async () => {
    expect(await claudeFilesBefore({ sessions: [original], messageId: "sent-before-checkpointing", cwd, paths: [notes] })).toBeNull();
    expect(await claudeFilesBefore({ sessions: [{ folder, sessionId: "gone" }], messageId: "m1", cwd, paths: [notes] })).toBeNull();
  });
});
