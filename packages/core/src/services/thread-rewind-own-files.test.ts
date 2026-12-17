import { checkpoints, threads } from "@openorc/db";
import { commitAll, git } from "@openorc/git";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { claudeThreads, core, notes, project, root, rpc, turn } from "./test-fixtures/claude-threads.js";

claudeThreads();

beforeEach(async () => {
  await writeFile(path.join(root, "notes.txt"), "start\n");
});

const read = (file: string) => readFile(path.join(root, file), "utf8").catch(() => null);
const status = async () => (await git(root, ["status", "--porcelain"])).stdout;

/** A conversation whose first message's turn writes the notes, after `work` changed whatever else the turn changes. */
async function opened(work: () => Promise<void> = async () => {}) {
  const thread = threads.insert(core.db, { projectId: project.id, title: "Own files", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });
  const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
  const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "First", promptMessageId: "m1" });
  await work();
  await turn(thread, "one\n");
  return { thread, run };
}

/** Other people's merged work arriving as `git pull --ff-only` brings it: committed in another clone, then fast-forwarded into the folder. */
async function pull(files: Record<string, string>) {
  const clone = await mkdtemp(path.join(os.tmpdir(), "openorc-rewind-clone-"));
  try {
    await git(clone, ["clone", "-q", root, "."]);
    await git(clone, ["config", "user.email", "someone@example.com"]);
    await git(clone, ["config", "user.name", "Someone"]);
    for (const [file, text] of Object.entries(files)) await writeFile(path.join(clone, file), text);
    await commitAll(clone, "Merged work");
    await git(root, ["pull", "-q", "--ff-only", clone, "main"]);
  } finally {
    await rm(clone, { recursive: true, force: true });
  }
}

describe("rewinding the files in the conversation's folder", () => {
  it("lists and puts back only the files its own turns changed, leaving a pull and another conversation's staged file as they are", async () => {
    await pull({ "readme.md": "readme\n" });
    // A command in the turn makes a file Claude's file tools never name.
    const { thread } = await opened(() => writeFile(path.join(root, "built.txt"), "built\n"));
    await pull({ "readme.md": "readme, merged\n", "pulled.txt": "pulled\n" });
    await writeFile(path.join(root, "other.txt"), "another conversation's\n");
    await git(root, ["add", "other.txt"]);

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).toMatchObject({
      filesBlocked: null,
      files: [
        { path: "built.txt", added: 0, removed: 1 },
        { path: "notes.txt", added: 1, removed: 1 },
      ],
    });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "files" });

    expect(await notes()).toBe("start\n");
    expect(await read("built.txt")).toBeNull();
    expect(await read("readme.md")).toBe("readme, merged\n");
    expect(await read("pulled.txt")).toBe("pulled\n");
    expect(await status()).toBe("A  other.txt\n");
  });

  it("saves the files as they were, so Checkpoints' Restore can undo the rewind, and that Restore still puts back the whole folder", async () => {
    const { thread } = await opened();
    await writeFile(path.join(root, "theirs.txt"), "another conversation's\n");
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "files" });
    const [starting, , before] = checkpoints.listForThread(core.db, thread.id);
    expect(before?.note).toBe("Before rewinding");

    await core.threads.restore(thread.id, before!.id);
    expect(await notes()).toBe("one\n");
    expect(await read("theirs.txt")).toBe("another conversation's\n");

    expect((await core.threads.restorePreview(thread.id, starting!.id)).files.map((file) => file.path)).toEqual(["notes.txt", "theirs.txt"]);
    await core.threads.restore(thread.id, starting!.id);
    expect(await notes()).toBe("start\n");
    expect(await read("theirs.txt")).toBeNull();
  });

  it("puts a file its turn and someone else both changed back whole, losing the later change", async () => {
    const { thread } = await opened();
    await writeFile(path.join(root, "notes.txt"), "one\nand mine\n");

    expect((await core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).files).toEqual([{ path: "notes.txt", added: 1, removed: 2 }]);
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "files" });

    expect(await notes()).toBe("start\n");
  });

  it("leaves what changed between its turns, and puts back what each later turn changed", async () => {
    const { thread, run } = await opened();
    await writeFile(path.join(root, "between.txt"), "the user's\n");
    await rpc("runs.send", { runId: run.id, text: "Second", messageId: "m2" });
    await writeFile(path.join(root, "second.txt"), "second turn\n");
    await turn(thread, "two\n");

    expect((await core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).files).toEqual([
      { path: "notes.txt", added: 1, removed: 1 },
      { path: "second.txt", added: 0, removed: 1 },
    ]);
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "files" });

    expect(await notes()).toBe("start\n");
    expect(await read("second.txt")).toBeNull();
    expect(await read("between.txt")).toBe("the user's\n");
  });
});
